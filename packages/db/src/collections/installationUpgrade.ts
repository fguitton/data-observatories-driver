import type { Db } from 'mongodb';

import { installation, installationVersion, type Phase } from '../installation';
import { destinationId, destinationKey, verifyDestination } from '../storageDestination';
import { reason, holds, live, key, inspectCoordinator } from './installationState';
import { checkPendingTilePools } from './legacyJobs';
import { applyUpgrade, installationIntegrity, registrationPlan } from './upgrade';
import { inspectConfiguration, type UpgradeRuntime } from './upgradeConfig';

const majority = { writeConcern: { w: 'majority' as const } };
const ttl = 30000;
const extend = { $add: ['$$NOW', ttl] };

async function claim(db: Db, owner: string, force: boolean, destination: string) {
    return db.client.withSession((session) =>
        session.withTransaction(
            async () => {
                const state = installation(db);
                const report = await inspectCoordinator(db, session);
                if (report.status === 'active') return 'wait';
                if (report.failure) throw Error(report.failure);
                if (report.pendingDestination && report.pendingDestination !== destination)
                    throw Error(
                        'Resume the interrupted upgrade with the original storage destination.'
                    );
                if (
                    report.version > 0 &&
                    !(await db
                        .collection('config')
                        .findOne({ key: destinationKey }, { session, projection: { _id: 1 } }))
                )
                    throw Error(
                        'Missing storage destination on an upgraded installation. Restore the original configuration.'
                    );
                if (report.status === 'ready' && report.version === installationVersion && !force)
                    return 'ready';
                await state.updateOne(
                    key,
                    [
                        {
                            $set: {
                                version: report.version,
                                target: installationVersion,
                                phase: 'checking',
                                ...(report.pendingDestination
                                    ? { pendingDestination: report.pendingDestination }
                                    : {}),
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
    await checkPendingTilePools(db, failures, runtime);
    const config = await inspectConfiguration(db, failures, runtime);
    if ((await registrationPlan(db, failures)).action !== 'preserve')
        failures.push('Missing registration policy on an upgraded database');
    if (config.unverified.length || failures.length)
        throw Error([...failures, ...config.unverified].join('\n'));
    const integrity = await installationIntegrity(db, runtime, true);
    if (integrity.failures.length) throw Error(integrity.failures.join('\n'));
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
    const target = runtime.namespace(runtime.settings);
    for (;;) {
        if (options.stopping?.()) throw Error('Stopping during upgrade');
        const status = await claim(db, owner, !!options.force, destinationId(target)).catch(
            (err: unknown) => {
                if ((err as { code?: number }).code === 11000) return 'wait';
                throw err;
            }
        );
        if (status === 'ready') {
            await checkCurrent(db, runtime);
            await verifyDestination(db, target, false);
            await runtime.checkStorage?.(false);
            await runtime.checkIdentity?.(db, 'verify');
            await runtime.checkLocalLibrary?.(db, true);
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
                        ...(phase === 'applying'
                            ? {
                                  mutated: true,
                                  pendingDestination: destinationId(target),
                                  ...(target
                                      ? {
                                            storageIdentity: {
                                                $cond: [
                                                    { $lt: ['$version', 7] },
                                                    {
                                                        $ifNull: [
                                                            '$storageIdentity',
                                                            crypto.randomUUID()
                                                        ]
                                                    },
                                                    '$storageIdentity'
                                                ]
                                            }
                                        }
                                      : {})
                              }
                            : {})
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
                        $unset: { owner: '', until: '', ...(ok ? { pendingDestination: '' } : {}) }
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
        await applyUpgrade(
            db,
            true,
            options.registration,
            runtime,
            async (phase) => {
                if (options.stopping?.()) throw Error('Stopping during upgrade');
                await renew(phase);
                if (phase === 'applying') await runtime.checkIdentity?.(db, 'prepare');
            },
            reason(owner)
        );
        await renew();
        await options.confirmStorage?.();
        await runtime.checkIdentity?.(db, 'activate');
        await runtime.checkLocalLibrary?.(db, true);
        await renew();
        await verifyDestination(db, target, true, runtime.key);
        // Explicit maintenance only. Never collect during an ordinary restart,
        // before verifying all sources and the pinned storage destination, or
        // while other gateways have permission to publish references.
        if (options.force && runtime.reclaimGit) {
            await renew();
            await runtime.reclaimGit(db, renew);
            await renew();
        }
        await finish(true);
    } catch (error) {
        await finish(false).catch(() => {});
        throw error;
    } finally {
        clearInterval(timer);
    }
}
