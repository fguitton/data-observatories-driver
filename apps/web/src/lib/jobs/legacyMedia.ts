import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { storageIdentity } from './mediaPool';

async function fingerprint(file: string) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}
export function localLegacyMedia(assets: string, tmp: string) {
    return async ({ video, name }: { video: boolean; name: string }, apply: boolean) => {
        if (!/^[-\w]+\.[\w]+$/.test(name)) return false;
        const source = join(video ? tmp : assets, name);
        const stat = await lstat(source).catch(() => null);
        if (!stat?.isFile() || !stat.size) return false;
        if (video) {
            const dir = join(assets, '.video-inputs');
            const dest = join(dir, name);
            const existing = await lstat(dest).catch((e: NodeJS.ErrnoException) => {
                if (e.code !== 'ENOENT') throw e;
                return null;
            });
            if (
                existing &&
                (!existing.isFile() ||
                    existing.size !== stat.size ||
                    (await fingerprint(dest)) !== (await fingerprint(source)))
            )
                return false;
            if (apply && !existing) {
                await mkdir(dir, { recursive: true });
                const temp = join(dir, '.upgrade-' + randomUUID());
                try {
                    await copyFile(source, temp);
                    if ((await fingerprint(temp)) !== (await fingerprint(source)))
                        throw Error('Legacy video changed during staging');
                    await link(temp, dest);
                } finally {
                    await unlink(temp).catch(() => {});
                }
            }
        }
        return apply ? storageIdentity(assets) : true;
    };
}
