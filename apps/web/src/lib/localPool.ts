import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, link, unlink, lstat } from 'node:fs/promises';
import { join } from 'node:path';

// Storage identity survives replacement of a gateway. Two independent local
// directories must never share claims merely because they use the same MongoDB.
export async function storageIdentity(directory: string, recovered?: string) {
    const file = join(directory, '.vizzy-pool');
    await mkdir(directory, { recursive: true });
    try {
        return await readIdentity(file);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    if (recovered && !/^media:[0-9a-f-]{36}$/.test(recovered))
        throw Error('Invalid local media pool');
    const candidate = recovered?.slice(6) ?? randomUUID();
    const temp = file + '.' + randomUUID();
    await writeFile(temp, candidate, { flag: 'wx' });
    try {
        await link(temp, file);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    } finally {
        await unlink(temp);
    }
    return readIdentity(file);
}
export async function readIdentity(file: string) {
    if (!(await lstat(file)).isFile()) throw Error('Invalid media pool identity');
    const id = (await readFile(file, 'utf8')).trim();
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('Invalid media pool identity');
    return 'media:' + id;
}

export async function verifyLocalPool(directory: string, pool: string) {
    if ((await readIdentity(join(directory, '.vizzy-pool')).catch(() => null)) !== pool || !pool)
        throw Error(
            'Local media pool mismatch. Mount the original asset directory including .vizzy-pool.'
        );
}
