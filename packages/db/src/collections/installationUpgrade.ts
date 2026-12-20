import type { Db } from 'mongodb';

import { compatible, installation, installationVersion, type Phase } from '../installation';
import { createCollections } from './index';
import { applyUpgrade, checkVersions, registrationPlan } from './upgrade';
import { inspectConfiguration, type UpgradeRuntime } from './upgradeConfig';

const majority = { writeConcern: { w: 'majority' as const } };
const ttl = 30000;
const reason = (owner: string) => 'installation-upgrade-' + owner;
const holds = (db: Db) => db.collection<{ _id: string; reason: string }>('vizzyEditingHolds');
const key = { _id: 'studio' as const };
const live = { $expr: { $gt: ['$until', '$$NOW'] } };
const extend = { $add: ['$$NOW', ttl] };

async function claim(db: Db, owner: string, force: boolean) {
    return db.client.withSession((session) =>
        session.withTransaction(
            async () => {
                const state = installation(db);
                const row = await state.findOne(key, { session });
                const hold = await holds(db).findOne({ _id: 'editing' }, { session });
                if (
                    row &&
                    (!Number.isSafeInteger(row.version) ||
                        row.version < 0 ||
                        row.version > installationVersion ||
                        row.target !== installationVersion ||
                        !['checking', 'applying', 'verifying', 'ready', 'blocked'].includes(
                            row.phase
                        ))
                )
                    throw Error('Unsupported installation schema or migration state');
                if (hold && (!row?.owner || hold.reason !== reason(row.owner)))
                    throw Error('Editing held for maintenance. Review the hold before startup.');
                if (compatible(row) && !force) return 'ready';
                if (row?.owner && (await state.findOne({ ...key, ...live }, { session })))
                    return 'wait';
                await state.updateOne(
                    key,
                    [
                        {
                            $set: {
                                version: row?.version ?? 0,
                                target: installationVersion,
                                phase: 'checking',
                                owner,
                                updatedAt: '$$NOW',
                                until: extend
                            }
                        }
                    ],
                    { upsert: true, session }
                );
                await holds(db).updateOne(
                    { _id: 'editing' },
                    { $set: { reason: reason(owner) } },
                    { session, upsert: true }
                );
                return 'owned';
            },
            { ...majority, readConcern: { level: 'snapshot' } }
        )
    );
}

async function checkCurrent(db: Db, runtime: UpgradeRuntime) {
    const failures: string[] = [];
    const config = await inspectConfiguration(db, failures, runtime);
    if ((await registrationPlan(db, failures)).action !== 'preserve')
        failures.push('Missing registration policy on an upgraded database');
    if (config.unverified.length || failures.length)
        throw Error([...failures, ...config.unverified].join('\n'));
    await checkVersions(db, new Set(), failures, runtime);
    if (failures.length) throw Error(failures.join('\n'));
    // Reject mixed restores even when their installation marker says current.
    for (const repo of Object.values(createCollections(db))) {
        const bad = await db
            .collection(repo.collectionName)
            .findOne({ _version: { $gt: repo.currentVersion } }, { projection: { _id: 1 } });
        if (bad)
            throw Error('Unsupported schema in ' + repo.collectionName + ' on ' + String(bad._id));
    }
    for (const [name, field, max] of [
        ['commits', 'content.slideSchema', 2],
        ['projects', 'workspaceVersion', 1],
        ['user', 'permissionsVersion', 1]
    ] as const) {
        if (
            await db.collection(name).findOne({ [field]: { $gt: max } }, { projection: { _id: 1 } })
        )
            throw Error('Unsupported ' + field + ' in ' + name);
    }
}

export async function coordinateUpgrade(
    db: Db,
    runtime: UpgradeRuntime,
    options: {
        confirmStorage?: () => Promise<void>;
        force?: boolean;
        registration?: string;
        stopping?: () => boolean;
    } = {}
) {
    const owner = crypto.randomUUID();
    for (;;) {
        if (options.stopping?.()) throw Error('Stopping during upgrade');
        const status = await claim(db, owner, !!options.force).catch((err: unknown) => {
            if ((err as { code?: number }).code === 11000) return 'wait';
            throw err;
        });
        if (status === 'ready') {
            await checkCurrent(db, runtime);
            await options.confirmStorage?.();
            return;
        }
        if (status === 'owned') break;
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const state = installation(db);
    let lost = false;
    const renew = async (phase?: Phase) => {
        if (lost) throw Error('Installation upgrade lease lost');
        const updated = await state.updateOne(
            { ...key, owner, ...live },
            [
                {
                    $set: {
                        until: extend,
                        updatedAt: '$$NOW',
                        ...(phase ? { phase } : {}),
                        ...(phase === 'applying' ? { mutated: true } : {})
                    }
                }
            ],
            majority
        );
        if (!updated.matchedCount) throw Error('Installation upgrade lease lost');
    };
    const timer = setInterval(
        () =>
            void renew().catch(() => {
                lost = true;
            }),
        ttl / 4
    );
    const finish = async (ok: boolean) =>
        db.client.withSession((session) =>
            session.withTransaction(async () => {
                const result = await state.updateOne(
                    { ...key, owner, ...live },
                    {
                        $set: ok
                            ? { phase: 'ready', version: installationVersion, mutated: false }
                            : { phase: 'blocked' },
                        $currentDate: { updatedAt: true },
                        $unset: { owner: '', until: '' }
                    },
                    { session }
                );
                if (!result.matchedCount) throw Error('Installation upgrade lease lost');
                const removed = await holds(db).deleteOne(
                    { _id: 'editing', reason: reason(owner) },
                    { session }
                );
                if (!removed.deletedCount) throw Error('Installation editing hold changed');
            }, majority)
        );
    try {
        await applyUpgrade(db, true, options.registration, runtime, async (phase) => {
            if (options.stopping?.()) throw Error('Stopping during upgrade');
            await renew(phase);
        });
        await options.confirmStorage?.();
        await finish(true);
    } catch (error) {
        await finish(false).catch(() => {});
        throw error;
    } finally {
        clearInterval(timer);
    }
}
