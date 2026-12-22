import { link, readdir, stat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { verifyGatewayStorage } from '~/lib/gatewayStorage';

import { objectStore, assetKey, videoKey } from '../assetStorage';
import { ASSET_DIR } from '../serverVariables';
import { heartbeatJob } from './repo';
import type { JobDocument } from './types';

export async function stageSource(name: string, local: string, dir: string, video = false) {
    const key = video ? videoKey(name) : assetKey(name);
    const store = objectStore();
    if (!store) return join(local, name);
    const input = join(dir, 'input');
    await mkdir(input);
    const path = join(input, name);
    const response = await store.read(key);
    const written = await Bun.write(path, response);
    if (written !== Number(response.headers.get('content-length')))
        throw Error('Incomplete media input');
    return path;
}

// A worker writes into its own scratch directory. Publishing an immutable
// completed file is atomic and safe to repeat after losing a lease.
export async function publishMedia(job: JobDocument, dir: string) {
    await verifyGatewayStorage(true);
    if (!(await heartbeatJob(job._id, job.leaseOwner!))) throw Error('Media job lease lost');
    for (const name of await readdir(dir)) {
        if (name === 'input') continue;
        const store = objectStore();
        if (store) {
            const key = assetKey(name);
            const path = join(dir, name);
            if (!(await heartbeatJob(job._id, job.leaseOwner!)))
                throw Error('Media job lease lost');
            try {
                await store.file(key, path, undefined, true);
            } catch (error) {
                if (
                    !String(error).includes('(412)') ||
                    (await store.size(key)) !== (await stat(path)).size
                )
                    throw error;
            }
            continue;
        }
        await link(join(dir, name), join(ASSET_DIR, name)).catch((e) => {
            if (e.code !== 'EEXIST') throw e;
        });
    }
}
