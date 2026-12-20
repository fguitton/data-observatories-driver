import { createHash } from 'node:crypto';

import type { ObjectStore } from './assetStorage';

async function digest(body: ReadableStream<Uint8Array>) {
    const hash = createHash('sha256');
    for await (const chunk of body) hash.update(chunk);
    return hash.digest('hex');
}

// Reuse a partial import only if the entire object matches. Multipart ETags
// and matching sizes alone cannot establish that a previous upload succeeded.
export async function verifiedCopy(store: ObjectStore, key: string, source: Blob, apply: boolean) {
    const size = await store.size(key);
    if (size === null) {
        if (!apply) return 'missing';
        await store.put(key, source, undefined, true);
    } else if (size !== source.size) throw Error('Size conflict for ' + key);
    const expected = await digest(source.stream());
    const remote = await store.read(key);
    if ((await digest(remote.body!)) !== expected) throw Error('Content conflict for ' + key);
    return size === null ? 'copied' : 'existing';
}
