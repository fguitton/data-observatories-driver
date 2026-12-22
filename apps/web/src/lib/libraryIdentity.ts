import { compatible, readInstallation, storageMarkerKey } from '@repo/db/installation';
import type { Db } from 'mongodb';

import { verifyDestination } from '../../../../packages/db/src/storageDestination';
import type { ObjectStore } from './assetStorage';
import { verifyLocalPool } from './localPool';

export const mismatch =
    'Shared library identity is missing or incorrect. Restore the matching database and bucket.';

export async function identity(store: ObjectStore, token: string | undefined) {
    if (!token || !/^[0-9a-f-]{36}$/.test(token)) throw Error(mismatch);
    const size = await store.size(storageMarkerKey);
    if (size === null) return false;
    if (size !== token.length || (await (await store.read(storageMarkerKey)).text()) !== token)
        throw Error(mismatch);
    return true;
}

// Coalesce gateway polling and readiness probes, including failures. Publishers
// always request a fresh check, even inside the two second polling window.
export function storageGuard(check: () => Promise<void>, now = Date.now) {
    let pending: Promise<void> | undefined,
        cached: Promise<void> | undefined,
        until = 0;
    return (fresh = false) => {
        if (pending) return pending;
        if (!fresh && cached && now() < until) return cached;
        until = now() + 2000;
        pending = Promise.resolve()
            .then(check)
            .finally(() => {
                pending = undefined;
            });
        cached = pending;
        return pending;
    };
}

export async function verifyWorkerStorage(db: Db, store: ObjectStore | null, assets: string) {
    const row = await readInstallation(db);
    if (!row || !compatible(row))
        throw Error('Studio installation upgrade incomplete or incompatible');
    await verifyDestination(db, store?.namespace, false);
    if (store) {
        if (!(await identity(store, row.storageIdentity))) throw Error(mismatch);
    } else {
        if (!row.localPool) throw Error('Start the gateway to verify the local media pool first');
        await verifyLocalPool(assets, row.localPool);
    }
}
