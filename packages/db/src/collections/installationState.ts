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
    const hold = await holds(db).findOne({ _id: 'editing' }, { session });
    const moving = row && ['checking', 'applying', 'verifying'].includes(row.phase);
    const info = { version: row?.version ?? 0, phase: row?.phase ?? 'absent' };
    if (
        row &&
        (!Number.isSafeInteger(row.version) ||
            row.version < 0 ||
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
