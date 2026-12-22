import type { ClientSession, Db } from 'mongodb';

import {
    compatible,
    previousInstallation,
    installation,
    installationVersion
} from '../installation';

export const reason = (owner: string) => 'installation-upgrade-' + owner;
export const holds = (db: Db) =>
    db.collection<{ _id: string; reason: string }>('vizzyEditingHolds');
export const key = { _id: 'studio' as const };
export const live = { $expr: { $gt: ['$until', '$$NOW'] } };

// Use Mongo time for both the dry run and the transactional claim. The report
// never exposes the lease owner or the contents of another maintenance hold.
export async function inspectCoordinator(
    db: Db,
    session?: ClientSession,
    ownHold?: string
): Promise<{
    version: number;
    pendingDestination?: string;
    phase: string;
    status:
        | 'invalid'
        | 'held'
        | 'owned'
        | 'active'
        | 'resume'
        | 'lost'
        | 'ready'
        | 'new'
        | 'blocked'
        | 'checking'
        | 'applying'
        | 'verifying';
    failure?: string;
}> {
    const state = installation(db);
    const row = await state.findOne(key, { session });
    // Main never wrote a storage pin. A missing coordinator on a pinned database
    // is a partial restore, not permission to adopt another library or reset sign-in.
    if (
        !row &&
        (await db
            .collection<{ _id: string }>('config')
            .findOne(
                { $or: [{ key: 'storage.destination' }, { _id: 'storage.destination' }] },
                { session, projection: { _id: 1 } }
            ))
    )
        return {
            version: 0,
            phase: 'absent',
            status: 'invalid',
            failure:
                'Missing installation record for a pinned library. Restore the matching vizzyInstallation record.'
        };
    const hold = await holds(db).findOne({ _id: 'editing' }, { session });
    const moving = row && ['checking', 'applying', 'verifying'].includes(row.phase);
    // A previous coordinator may have stopped after staging a video but before pinning
    // the destination. Its shared queue identity contains the same namespace digest.
    let pendingDestination = row?.pendingDestination;
    if (row && previousInstallation(row) && row.mutated && !pendingDestination) {
        const pin = await db
            .collection('config')
            .findOne({ key: 'storage.destination' }, { session, projection: { value: 1 } });
        const pools = await db
            .collection('jobs')
            .distinct(
                'nodeId',
                { nodeId: /^media:[a-f0-9]{64}$/, status: { $in: ['queued', 'running'] } },
                { session }
            );
        const identities = new Set<string>(pools.map((pool) => pool.replace(/^media:/, 's3:')));
        if (pin) identities.add(pin.value);
        if (identities.size !== 1)
            return {
                version: row.version,
                phase: row.phase,
                status: 'invalid',
                failure:
                    'Interrupted older upgrade without a unique storage destination. Resume with the original binaries and settings or restore the pre-upgrade backup.'
            };
        pendingDestination = [...identities][0];
    }
    const info = {
        version: row?.version ?? 0,
        phase: row?.phase ?? 'absent',
        pendingDestination
    };
    if (
        row &&
        (!Number.isSafeInteger(row.version) ||
            row.version < 0 ||
            (row.pendingDestination !== undefined &&
                (row.phase === 'ready' ||
                    typeof row.pendingDestination !== 'string' ||
                    !/^(local|s3:[0-9a-f]{64})$/.test(row.pendingDestination))) ||
            (row.target === installationVersion && row.mutated && !row.pendingDestination) ||
            row.version > installationVersion ||
            (row.target !== installationVersion && !previousInstallation(row)) ||
            (!moving && !['ready', 'blocked'].includes(row.phase)) ||
            (row.phase === 'ready' && !compatible(row) && !previousInstallation(row)) ||
            (moving
                ? typeof row.owner !== 'string' ||
                  !row.owner ||
                  !(row.until instanceof Date) ||
                  !Number.isFinite(row.until.getTime())
                : row.owner !== undefined || row.until !== undefined))
    )
        return {
            ...info,
            status: 'invalid',
            failure: 'Unsupported installation schema or migration state'
        };
    const offline = ownHold?.startsWith('offline-upgrade-') && ownHold === hold?.reason && !moving;
    if (hold && !offline && (!row?.owner || hold.reason !== reason(row.owner)))
        return {
            ...info,
            status: 'held',
            failure: 'Editing held for maintenance. Review the hold before startup.'
        };
    if (row?.owner) {
        const active = await state.findOne({ ...key, owner: row.owner, ...live }, { session });
        if (ownHold === reason(row.owner) && active && hold?.reason === ownHold)
            return { ...info, status: 'owned' };
        if (active)
            return {
                ...info,
                status: 'active',
                failure: 'Installation upgrade already in progress'
            };
        if (!ownHold) return { ...info, status: 'resume' };
    }
    if (ownHold && !offline)
        return {
            ...info,
            status: 'lost',
            failure: 'Installation upgrade lease or editing hold lost'
        };
    return { ...info, status: row?.phase ?? 'new' };
}
