import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

import { installation, readInstallation } from '@repo/db/installation';
import type { Db } from 'mongodb';

import { readIdentity, storageIdentity } from '../lib/localPool';
import { scanMedia, webpHeaderWidth } from './storageIntegrity';

export async function checkLocalLibrary(db: Db, directory: string, pin: boolean) {
    const state = await readInstallation(db);
    if (state?.localPool !== undefined) await verifyLocalPool(directory, state.localPool);
    // assetKey and videoKey already checked each filename. MBTiles are inspected separately.
    const path = (key: string) =>
        key.startsWith('assets/')
            ? join(directory, key.slice(7))
            : join(directory, '.video-inputs', key.slice('video-inputs/'.length));
    const result = await scanMedia(
        db,
        {
            local: true,
            async size(key) {
                const info = await lstat(path(key)).catch((err: NodeJS.ErrnoException) => {
                    if (err.code === 'ENOENT') return null;
                    throw err;
                });
                return info?.isFile() ? info.size : null;
            },
            async width(key) {
                const file = Bun.file(path(key));
                if (!(await file.exists())) return;
                return webpHeaderWidth(Buffer.from(await file.slice(0, 30).arrayBuffer()));
            }
        },
        async () => {}
    );
    if (result.issues)
        throw Error(
            'Missing or damaged local media. Mount the original asset directory or restore ' +
                result.examples.join(', ')
        );
    if (!pin || !state || state.localPool !== undefined) return;
    const pool = await storageIdentity(directory);
    const claimed = await installation(db).updateOne(
        {
            _id: 'studio',
            phase: state.phase,
            owner: state.owner ?? { $exists: false },
            localPool: { $exists: false }
        },
        { $set: { localPool: pool } },
        { writeConcern: { w: 'majority' } }
    );
    if (!claimed.matchedCount && (await readInstallation(db))?.localPool !== pool)
        throw Error('Local media pool changed during verification');
}

export async function verifyLocalPool(directory: string, pool: string) {
    if ((await readIdentity(join(directory, '.vizzy-pool')).catch(() => null)) !== pool || !pool)
        throw Error(
            'Local media pool mismatch. Mount the original asset directory including .vizzy-pool.'
        );
}
