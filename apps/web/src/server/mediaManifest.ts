import { createHash } from 'node:crypto';

import type { AssetDocument } from '@repo/db/documents';

import { assetKey } from '../lib/assetStorage';
import type { indexUpload } from './workspace/library';

type Manifest = Awaited<ReturnType<typeof indexUpload>>;
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const blockSize = 1024 * 1024;

export function mediaIndexKey(asset: AssetDocument) {
    const project = String(asset.projectId);
    const key = asset.mediaIndex?.index;
    if (!/^[a-f0-9]{24}$/.test(project) || !key || !/^[a-f0-9]{64}$/.test(key))
        throw Error('Invalid media index for ' + asset.url);
    return 'workspaces/' + project + '/objects/' + key;
}

// SDK hashes describe the intended version. Archive checksums describe the bytes
// found during export, which can already be damaged. Verify both independently.
export async function verifyIndexedMedia(
    asset: AssetDocument,
    bytes: Buffer,
    open: (key: string) => Promise<ReadableStream<Uint8Array>>,
    progress?: () => Promise<void>
) {
    if (!asset.mediaIndex || digest(bytes) !== asset.mediaIndex.index)
        throw Error('Missing or damaged media index for ' + asset.url);
    const { version, ...snapshot } = JSON.parse(bytes.toString()) as Manifest;
    if (
        version !== asset.mediaIndex.version ||
        digest(JSON.stringify(snapshot)) !== version ||
        snapshot.id !== String(asset._id) ||
        snapshot.original.file !== asset.url ||
        (snapshot.poster?.file ?? null) !==
            (asset.previewUrl === asset.url ? null : (asset.previewUrl ?? null))
    )
        throw Error('Inconsistent media index for ' + asset.url);
    const seen = new Set<string>();
    const block = Buffer.allocUnsafe(blockSize);
    for (const part of [
        snapshot.original,
        ...snapshot.variants,
        ...(snapshot.poster ? [snapshot.poster] : [])
    ]) {
        if (seen.has(part.file)) continue;
        seen.add(part.file);
        const key = assetKey(part.file);
        const size = part.info.size;
        if (
            !Number.isSafeInteger(size) ||
            size <= 0 ||
            !Array.isArray(part.hashes) ||
            part.hashes.length !== Math.ceil(size / blockSize)
        )
            throw Error('Invalid indexed media length ' + key);
        let i = 0,
            used = 0,
            total = 0;
        const finish = () => {
            if (digest(block.subarray(0, used)) !== part.hashes[i++])
                throw Error('Indexed media content mismatch ' + key);
            used = 0;
        };
        for await (const chunk of await open(key)) {
            total += chunk.length;
            if (total > size) throw Error('Indexed media length mismatch ' + key);
            for (let pos = 0; pos < chunk.length;) {
                const n = Math.min(chunk.length - pos, blockSize - used);
                block.set(chunk.subarray(pos, pos + n), used);
                pos += n;
                used += n;
                if (used === blockSize) {
                    finish();
                    await progress?.();
                }
            }
        }
        if (total !== size) throw Error('Indexed media length mismatch ' + key);
        if (used) finish();
    }
}
