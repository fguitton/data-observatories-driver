import type { Db, ClientSession } from 'mongodb';

// Bump this when the previous image cannot safely read the new storage shape.
// Keep the OCI compatibility label in sync (checked by the packaging tests).
export const installationVersion = 7;
export type Phase = 'checking' | 'applying' | 'verifying' | 'ready' | 'blocked';
export const storageMarkerKey = 'vizzy/library-identity';
export interface StorageScan {
    thorough?: boolean;
    id: string;
    status: 'running' | 'complete' | 'interrupted';
    updatedAt: Date;
    checked: number;
    issues: number;
    examples: string[];
}
export interface Installation {
    _id: 'studio';
    version: number;
    target: number;
    phase: Phase;
    owner?: string;
    until?: Date;
    mutated?: boolean;
    pendingDestination?: string;
    storageIdentity?: string;
    localPool?: string;
    storageScan?: StorageScan;
    updatedAt: Date;
}
// oxlint-disable-next-line repo/no-direct-db-collection -- Shared installation state also used by the standalone worker and deployment agent.
export const installation = (db: Db) => db.collection<Installation>('vizzyInstallation');
export const readInstallation = (db: Db) =>
    installation(db).findOne({ _id: 'studio' }, { readConcern: { level: 'majority' } });
export function previousInstallation(row: Installation) {
    return (
        (row.target === 1 ||
            row.target === 2 ||
            row.target === 3 ||
            row.target === 4 ||
            row.target === 5 ||
            row.target === 6) &&
        Number.isSafeInteger(row.version) &&
        row.version >= 0 &&
        row.version <= row.target &&
        (row.phase !== 'ready' || row.version === row.target)
    );
}
export function compatible(row: Installation | null) {
    return (
        row?.phase === 'ready' &&
        row.version === installationVersion &&
        row.target === installationVersion
    );
}
export async function requireInstallation(db: Db, session?: ClientSession) {
    const row = await installation(db).findOne({ _id: 'studio' }, { session });
    if (!compatible(row)) throw Error('Studio installation upgrade incomplete or incompatible');
}

/** Other pools must be declared explicitly on each gateway in a multi-pool deployment. */
export function tilePools(env: Record<string, string | undefined>) {
    return new Set(
        [env.IMAGE_DEEP_ZOOM_NODE_ID ?? '', ...(env.IMAGE_DEEP_ZOOM_POOL_IDS ?? '').split(',')]
            .map((id) => id.trim())
            .filter(Boolean)
    );
}
