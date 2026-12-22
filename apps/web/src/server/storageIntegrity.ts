import { createHash } from 'node:crypto';
import { extname } from 'node:path';

import type { AssetDocument } from '@repo/db/documents';
import {
    installation,
    readInstallation,
    storageMarkerKey,
    type StorageScan
} from '@repo/db/installation';
import {
    projectLibraryCollections,
    operationsCollections,
    workspaceCollections
} from '@repo/db/project-library';
import { ImageDeepZoomAsset } from '@repo/db/schema';
import type { Db, ObjectId } from 'mongodb';

import { assetKey, videoKey, tileKey, type ObjectStore } from '../lib/assetStorage';
import { identity, mismatch } from '../lib/libraryIdentity';
import type { WorkspaceDocuments } from './collections';
import { mediaIndexKey, verifyIndexedMedia } from './mediaManifest';
import { pyramidCoverage } from './tileRetention';

// The coordinator commits the random token before writes. Only a first adoption may create
// the matching object. A retry must tolerate a crash between the conditional PUT and activation.
export async function checkStorageIdentity(
    db: Db,
    store: ObjectStore,
    mode: 'preflight' | 'prepare' | 'activate' | 'verify'
) {
    const pool = 'media:' + createHash('sha256').update(store.namespace).digest('hex');
    if (
        await operationsCollections(db).jobs.findOne(
            {
                status: { $in: ['queued', 'running'] },
                type: {
                    $in: ['process_image_asset', 'process_video_asset', 'recognize_image_text']
                },
                nodeId: { $regex: /^media:/, $ne: pool }
            },
            { projection: { _id: 1 } }
        )
    )
        throw Error(
            'Pending media jobs belong to another storage pool. Restore the matching job queue.'
        );
    const row = await readInstallation(db);
    // Pre-v7 libraries may legitimately have no marker. Preflight must never create one.
    if (mode === 'preflight' && !row?.storageIdentity && (row?.version ?? 0) < 7) {
        if ((await store.size(storageMarkerKey)) !== null) throw Error(mismatch);
        if (!row?.version) return;
    }
    if (!row || (!row.storageIdentity && mode !== 'preflight')) throw Error(mismatch);
    const found = row.storageIdentity ? await identity(store, row.storageIdentity) : false;
    if (mode === 'verify' || row.version >= 7) {
        if (!found) throw Error(mismatch);
        return;
    }
    if (mode === 'prepare' || mode === 'preflight') {
        // A previously pinned bucket skips disk import. Verify its existing inventory once.
        if (row.version > 0) {
            const audit = await scanMedia(db, store, async () => {
                if ((await readInstallation(db))?.owner !== row.owner)
                    throw Error('Installation upgrade lease lost');
            });
            if (audit.issues)
                throw Error(
                    'Repair missing or damaged shared media before upgrading: ' +
                        audit.examples.join(', ')
                );
        }
        return;
    }
    if (!row.storageIdentity) throw Error(mismatch);
    if (!found) await store.put(storageMarkerKey, new Blob([row.storageIdentity]), undefined, true);
    if (!(await identity(store, row.storageIdentity))) throw Error(mismatch);
}

// All three WebP formats put the canvas width in the first 30 bytes. Do not pull
// multi-megabyte originals into the gateway just to identify a full-width alias.
async function webpWidth(store: InventorySource, key: string) {
    const size = await store.size(key);
    if (!size || size < 30) return;
    if (store.local) return store.width(key);
    return webpHeaderWidth(
        Buffer.from(await (await store.read(key, { start: 0, end: 29 })).arrayBuffer())
    );
}
export function webpHeaderWidth(header: Buffer) {
    if (
        header.length !== 30 ||
        header.toString('ascii', 0, 4) !== 'RIFF' ||
        header.toString('ascii', 8, 12) !== 'WEBP'
    )
        return;
    switch (header.toString('ascii', 12, 16)) {
        case 'VP8X':
            return 1 + header.readUIntLE(24, 3);
        case 'VP8 ':
            return header.readUInt16LE(26) & 0x3fff;
        case 'VP8L':
            if (header[20] === 0x2f) return 1 + (header.readUInt16LE(21) & 0x3fff);
    }
}

type InventorySource =
    | (Pick<ObjectStore, 'size' | 'read'> & { local?: false })
    | {
          local: true;
          prepare?(asset: AssetDocument): Promise<void>;
          allowLegacy: boolean;
          size: ObjectStore['size'];
          width(key: string): Promise<number | undefined>;
      };
type FileCheck = (
    key: string,
    expected?: number,
    tile?: boolean,
    fullWidth?: { key: string; width: number }
) => Promise<void>;

export function validMediaLength(length: number | null, expected?: number, tile = false) {
    return (
        length !== null &&
        length > 0 &&
        (!expected || expected === length) &&
        (!tile || (length >= 12 && length <= 2097152))
    );
}

// Only a pending or failed encode may lack its output. The original image is
// already durable before asynchronous processing can start.
export async function inventoryAsset(
    asset: Pick<
        AssetDocument,
        | 'url'
        | 'public'
        | 'deletedAt'
        | 'size'
        | 'videoOriginal'
        | 'mediaProcessing'
        | 'mediaFailure'
        | 'mediaIndex'
        | 'previewUrl'
        | 'sizes'
        | 'deepZoom'
    >,
    source: { local?: boolean; size: ObjectStore['size'] },
    check: FileCheck,
    pending: ReadonlyMap<string, string>,
    referenced: (url: string) => Promise<boolean>
) {
    if (asset.videoOriginal)
        await check(videoKey(asset.videoOriginal.file), asset.videoOriginal.bytes);
    const original = assetKey(asset.url);
    if (!asset.mediaIndex && asset.url.endsWith('.mp4') && (await source.size(original)) === null) {
        const input = pending.get(asset.url);
        // A flag alone cannot stand in for the missing output.
        if (input && (!asset.videoOriginal || asset.videoOriginal.file === input)) return;
        if (!asset.mediaProcessing && asset.mediaFailure) {
            if (asset.videoOriginal) return;
            if (
                asset.mediaFailure.code === 'source-missing' &&
                !asset.public &&
                !asset.deletedAt &&
                !(await referenced(asset.url))
            )
                return;
        }
    }
    const ext = extname(asset.url);
    // Older asynchronous video uploads retained the raw file size.
    await check(original, ext === '.mp4' ? undefined : asset.size);
    if (asset.previewUrl) await check(assetKey(asset.previewUrl));
    for (const width of asset.sizes ?? []) {
        await check(
            assetKey(asset.url.slice(0, -ext.length) + '_' + width + '.webp'),
            undefined,
            false,
            ext.toLowerCase() === '.webp' ? { key: original, width } : undefined
        );
    }
    if (!source.local && asset.deepZoom?.status === 'ready') {
        const image = ImageDeepZoomAsset.parse(asset.deepZoom);
        if (image.status !== 'ready') throw Error('Invalid tile metadata');
        const { levels, sourceId } = pyramidCoverage(image);
        for (const [z, level] of levels.entries())
            for (let x = 0; x < level.columns; x++)
                for (let y = 0; y < level.rows; y++)
                    await check(tileKey({ sourceId, z, x, y }), undefined, true);
    }
}

type Progress = Pick<StorageScan, 'checked' | 'issues' | 'examples'>;

// An online inventory is read-only. Check object lengths in bounded groups, including all
// ready tile levels. Avoid holding a Mongo cursor during a large tile pyramid.
export async function scanMedia(
    db: Db,
    store: InventorySource,
    progress: (value: Progress) => Promise<void>,
    thorough = false
) {
    const result: Progress = { checked: 0, issues: 0, examples: [] };
    let lastUpdate = Date.now();
    const issue = (key: string) => {
        result.issues++;
        if (result.examples.length < 5) result.examples.push(key);
    };
    const batch: Array<() => Promise<void>> = [];
    async function flush() {
        await Promise.all(batch.splice(0).map((run) => run()));
        if (Date.now() - lastUpdate > 3000) {
            await progress(result);
            lastUpdate = Date.now();
        }
    }
    async function check(
        key: string,
        expected?: number,
        tile = false,
        fullWidth?: { key: string; width: number }
    ) {
        batch.push(async () => {
            const length = await store.size(key);
            result.checked++;
            if (length === null && fullWidth) {
                // A full-width WebP variant can alias the original.
                if ((await webpWidth(store, fullWidth.key)) === fullWidth.width) return;
            }
            if (!validMediaLength(length, expected, tile)) issue(key);
        });
        if (batch.length >= 8) await flush();
    }
    const { assets, commits } = projectLibraryCollections(db);
    const pending = new Map<string, string>();
    for await (const job of operationsCollections(db).jobs.find({
        type: 'process_video_asset',
        status: { $in: ['queued', 'running'] }
    })) {
        const input = job.payload?.sourceFilename;
        if (!input || !job.payload.uploadId) {
            issue('video job ' + job._id);
            continue;
        }
        if (job.payload.pooled) await check(videoKey(input));
        else if (!store.local || !store.allowLegacy) {
            issue('unpooled video job ' + job._id);
            continue;
        }
        pending.set(job.payload.uploadId + '.mp4', input);
    }
    const referenced = async (url: string) =>
        !!(await commits.findOne(
            { 'content.slides.layers.url': { $in: [url, '/api/assets/' + url] } },
            { projection: { _id: 1 } }
        ));
    let last: ObjectId | undefined;
    for (;;) {
        const asset = (await assets.findOne(last ? { _id: { $gt: last } } : {}, {
            sort: { _id: 1 }
        })) as AssetDocument | null;
        if (!asset) break;
        last = asset._id;
        if (store.local) await store.prepare?.(asset);
        await inventoryAsset(asset, store, check, pending, referenced);
        if (asset.mediaIndex) {
            result.checked++;
            try {
                const key = mediaIndexKey(asset);
                if (store.local) {
                    const row = await workspaceCollections<WorkspaceDocuments>(db).objects.findOne(
                        { _id: key },
                        { projection: { _id: 1 } }
                    );
                    if (!row) issue(key);
                } else if (!thorough) {
                    if (!(await store.size(key))) issue(key);
                } else {
                    const bytes = Buffer.from(await (await store.read(key)).arrayBuffer());
                    await verifyIndexedMedia(
                        asset,
                        bytes,
                        async (name) => (await store.read(name)).body!,
                        flush
                    );
                }
            } catch {
                issue('Media index or content: ' + asset.url);
            }
        }
        await flush();
    }
    await flush();
    return result;
}

const idleMs = 90000;
const expired = {
    $lt: [{ $ifNull: ['$storageScan.updatedAt', new Date(0)] }, { $subtract: ['$$NOW', idleMs] }]
};
export async function storageReport(db: Db, store: ObjectStore | null) {
    if (!store) return null;
    const row = await readInstallation(db);
    const current = row?.storageScan;
    const interrupted =
        current?.status === 'running' &&
        (await installation(db).findOne({
            _id: 'studio',
            'storageScan.id': current.id,
            $expr: expired
        }));
    const verified = await identity(store, row?.storageIdentity).catch(() => false);
    return {
        verified,
        scan: current
            ? {
                  thorough: !!current.thorough,
                  status: interrupted ? ('interrupted' as const) : current.status,
                  at: current.updatedAt.getTime(),
                  checked: current.checked,
                  issues: current.issues,
                  examples: current.examples
              }
            : null
    };
}

export async function beginStorageScan(db: Db, store: ObjectStore, thorough = false) {
    await checkStorageIdentity(db, store, 'verify');
    const state = installation(db);
    const id = crypto.randomUUID();
    const claimed = await state.updateOne(
        {
            _id: 'studio',
            phase: 'ready',
            $or: [{ 'storageScan.status': { $ne: 'running' } }, { $expr: expired }]
        },
        [
            {
                $set: {
                    storageScan: {
                        thorough,
                        id,
                        status: 'running',
                        checked: 0,
                        issues: 0,
                        examples: [],
                        updatedAt: '$$NOW'
                    }
                }
            }
        ],
        { writeConcern: { w: 'majority' } }
    );
    if (!claimed.matchedCount) return;
    const save = async (status: StorageScan['status'], value?: Progress) => {
        const updated = await state.updateOne(
            {
                _id: 'studio',
                phase: 'ready',
                'storageScan.id': id,
                'storageScan.status': 'running'
            },
            {
                $set: {
                    'storageScan.status': status,
                    ...(value
                        ? {
                              'storageScan.checked': value.checked,
                              'storageScan.examples': value.examples,
                              'storageScan.issues': value.issues
                          }
                        : {})
                },
                $currentDate: { 'storageScan.updatedAt': true }
            }
        );
        if (!updated.matchedCount) throw Error('Library check superseded');
    };
    // A gateway exit leaves a short, fenced claim. An operator can restart the check on any peer.
    return {
        done: scanMedia(db, store, (v) => save('running', v), thorough)
            .then(async (result) => {
                await checkStorageIdentity(db, store, 'verify');
                await save('complete', result);
            })
            .catch(async () => {
                await save('interrupted').catch(() => {});
            })
    };
}
