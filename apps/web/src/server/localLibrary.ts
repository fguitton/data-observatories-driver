import { lstat, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { installation, readInstallation } from '@repo/db/installation';
import { operationsCollections, projectLibraryCollections } from '@repo/db/project-library';
import { ObjectId, type Db } from 'mongodb';

import { assetKey } from '../lib/assetStorage';
import { verifyLocalPool, storageIdentity, readIdentity } from '../lib/localPool';
import { derivatives } from './importLegacyAssets';
import { checkSource } from './legacySource';
import { scanMedia, webpHeaderWidth } from './storageIntegrity';

// A v7 installation can predate the Mongo pool pin. Only recover a unique
// local identity when every pending input is present on the mounted volume.
async function pendingPool(db: Db, directory: string) {
    const pools = new Set<string>();
    for await (const job of operationsCollections(db).jobs.find({
        type: { $in: ['process_image_asset', 'process_video_asset', 'recognize_image_text'] },
        status: { $in: ['queued', 'running'] },
        nodeId: /^media:/
    })) {
        pools.add(job.nodeId);
        if (pools.size !== 1 || !/^media:[a-f0-9-]{36}$/.test(job.nodeId))
            throw Error(
                'Conflicting media pools. Restore the original media directory and job queue.'
            );
        let name = job.payload?.sourceFilename;
        if (job.type === 'recognize_image_text') {
            const id = job.payload?.assetId;
            name = ObjectId.isValid(id)
                ? (await projectLibraryCollections(db).assets.findOne({ _id: new ObjectId(id) }))
                      ?.url
                : null;
        }
        if (!name || !/^[-\w]+[.][\w]+$/.test(name))
            throw Error('Invalid media job input ' + job._id);
        const path = join(
            directory,
            job.type === 'process_video_asset' ? '.video-inputs' : '',
            name
        );
        const file = await lstat(path).catch(() => null);
        if (!file?.isFile() || !file.size) throw Error('Restore missing media job input ' + name);
    }
    return [...pools][0];
}

export async function checkLocalLibrary(db: Db, directory: string, pin: boolean, apply = false) {
    const state = await readInstallation(db);
    if (state?.localPool !== undefined) await verifyLocalPool(directory, state.localPool);
    // assetKey and videoKey already checked each filename. MBTiles are inspected separately.
    const expected = await pendingPool(db, directory);
    const mounted = await readIdentity(join(directory, '.vizzy-pool')).catch(
        (e: NodeJS.ErrnoException) => {
            if (e.code !== 'ENOENT') throw e;
            return undefined;
        }
    );
    if (expected && mounted && expected !== mounted)
        throw Error('Local media pool mismatch for pending jobs');
    const inspect = !pin || (state?.phase === 'ready' && !state.localPool);
    const planned = new Map<string, number>();
    const path = (key: string) =>
        key.startsWith('assets/')
            ? join(directory, key.slice(7))
            : join(directory, '.video-inputs', key.slice('video-inputs/'.length));
    const result = await scanMedia(
        db,
        {
            local: true,
            allowLegacy: !pin,
            async prepare(asset) {
                if (!inspect) return;
                const original = path(assetKey(asset.url));
                const stat = await lstat(original).catch(() => null);
                if (!stat?.isFile()) return;
                if (asset.url.endsWith('.mp4')) {
                    try {
                        await checkSource(original, asset);
                    } catch (cause) {
                        throw Error(
                            'Invalid local video ' + asset.url + '. Restore the original video.',
                            { cause }
                        );
                    }
                }
                if (!asset.previewUrl && !asset.sizes?.length) return;
                await derivatives(asset, directory, async (key, bytes, generated) => {
                    if (!generated) return;
                    if (!apply && !pin) {
                        planned.set(key, bytes.size);
                        return;
                    }
                    const file = path(key);
                    const tmp = file + '.upgrade-' + crypto.randomUUID();
                    try {
                        await writeFile(tmp, new Uint8Array(await bytes.arrayBuffer()), {
                            flag: 'wx'
                        });
                        await rename(tmp, file);
                    } finally {
                        await unlink(tmp).catch(() => {});
                    }
                });
            },
            async size(key) {
                if (planned.has(key)) return planned.get(key)!;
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
    if (!apply && !pin) return;
    if (state?.localPool !== undefined) return;
    const pool = await storageIdentity(directory, expected);
    if (expected && pool !== expected) throw Error('Local media pool changed during verification');
    if (!pin || !state) return;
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
