import { lstat } from 'node:fs/promises';
import { extname, join } from 'node:path';

import type { AssetDocument } from '@repo/db/documents';
import { projectLibraryCollections } from '@repo/db/project-library';
import type { Db, ObjectId } from 'mongodb';
import sharp from 'sharp';

import { assetKey, type ObjectStore } from '../lib/assetStorage';
import { checkImage } from '../lib/jobs/mediaIntegrity';
import { publishTiles } from '../lib/jobs/publishTiles';
import { MediaIntegrityError } from '../lib/mediaFailure';
import { verifiedCopy } from '../lib/verifiedCopy';
import { checkSource } from './legacySource';
import { posterFrame, recoverVideo } from './recoverLegacyVideo';
import { pyramidPlan } from './tileRetention';

async function regular(path: string, recoverable = false) {
    const info = await lstat(path).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
        return null;
    });
    if (info && !info.isFile()) throw Error('Invalid media file');
    if (info && !info.size && !recoverable) throw Error('Empty media file');
    return !!info?.size;
}

// Only derived bytes may be replaced. A link, directory or access error must still stop the import.
function mediaPath(directory: string, name: string) {
    if (typeof name !== 'string' || name.startsWith('.')) throw Error('Invalid stored media name');
    assetKey(name);
    return join(directory, name);
}

// The disk and S3 paths must generate exactly the same derivatives. An indexed or
// deleted upload has immutable bytes, so a missing dependency needs restoration.
export async function derivatives(
    asset: Pick<
        AssetDocument,
        'url' | 'mediaIndex' | 'deletedAt' | 'previewUrl' | 'sizes' | 'deepZoom'
    >,
    directory: string,
    copy: (key: string, bytes: Blob, generated?: boolean) => Promise<void>
) {
    let rebuilt = 0;
    const pathFor = (name: string) => mediaPath(directory, name);
    const video = asset.url.endsWith('.mp4');
    const file = pathFor(asset.url);
    const original = async (name: string) => {
        const path = pathFor(name);
        if (!(await regular(path))) throw Error('Missing local file ' + name);
        await checkImage(path);
        await copy(assetKey(name), Bun.file(path));
        return path;
    };
    let source: string | Buffer = file;
    if (asset.previewUrl) {
        const preview = pathFor(asset.previewUrl);
        const rebuildable =
            video &&
            !asset.mediaIndex &&
            !asset.deletedAt &&
            asset.previewUrl === asset.url.slice(0, -4) + '.jpg';
        if (!rebuildable) source = await original(asset.previewUrl);
        else if (await readableImage(preview)) {
            source = preview;
            await copy(assetKey(asset.previewUrl), Bun.file(preview));
        } else {
            source = await posterFrame(file);
            await copy(
                assetKey(asset.previewUrl),
                new Blob([new Uint8Array(source)], { type: 'image/jpeg' }),
                true
            );
            rebuilt++;
        }
    }
    const ext = extname(asset.url);
    for (const width of new Set<number>(asset.sizes ?? [])) {
        if (!Number.isSafeInteger(width) || width <= 0 || !ext)
            throw Error('Invalid image variant');
        const name = asset.url.slice(0, -ext.length) + '_' + width + '.webp';
        if (await readableImage(pathFor(name))) {
            await copy(assetKey(name), Bun.file(pathFor(name)));
            continue;
        }
        const meta = await sharp(source).metadata();
        // WebP uploads use the original for the full width.
        if (source === file && ext.toLowerCase() === '.webp' && meta.width === width) continue;
        if (
            asset.mediaIndex ||
            asset.deletedAt ||
            asset.deepZoom ||
            !meta.width ||
            width > meta.width ||
            width > 16383
        )
            throw Error('Missing protected or invalid variant ' + name);
        // Match generateVariants. Rebuild only a missing, unpinned derivative.
        const image = sharp(source).rotate();
        const full = width === meta.width;
        if (!full) image.resize(width, undefined, { fit: 'inside', withoutEnlargement: true });
        const bytes = await image.webp({ quality: full ? 85 : 80 }).toBuffer();
        await copy(assetKey(name), new Blob([new Uint8Array(bytes)], { type: 'image/webp' }), true);
        rebuilt++;
    }

    return rebuilt;
}

async function readableImage(path: string) {
    if (!(await regular(path, true))) return false;
    try {
        await checkImage(path);
        return true;
    } catch (error) {
        if (!(error instanceof MediaIntegrityError)) throw error;
        return false;
    }
}

// Import only media named in MongoDB, including recoverable soft deletions.
// Never traverse scratch directories, follow file links or upload unrelated files.
export async function importLegacyAssets(
    db: Db,
    store: ObjectStore,
    directory: string,
    root: string,
    apply: boolean,
    check: () => Promise<void>,
    tmp = join(root, 'tmp')
) {
    const assets = projectLibraryCollections(db).assets;
    const report = {
        assets: 0,
        existing: 0,
        copied: 0,
        missing: 0,
        rebuilt: 0,
        queued: 0,
        unavailable: 0,
        bytes: 0
    };
    const total = await assets.countDocuments();
    const copy = async (key: string, source: Blob) => {
        const state = await verifiedCopy(store, key, source, apply);
        report[state]++;
        if (state !== 'existing') report.bytes += source.size;
    };
    const pathFor = (name: string) => mediaPath(directory, name);
    async function original(name: string, inspect: (path: string) => Promise<void> = checkImage) {
        const path = pathFor(name);
        if (!(await regular(path))) throw Error('Missing local file ' + name);
        await inspect(path);
        await copy(assetKey(name), Bun.file(path));
        return path;
    }
    // A single video can take longer than the idle lifetime of a Mongo cursor.
    let last: ObjectId | undefined;
    for (;;) {
        const asset = await assets.findOne<
            Omit<AssetDocument, 'id' | 'projectId'> & { projectId: ObjectId }
        >(last ? { _id: { $gt: last } } : {}, {
            sort: { _id: 1 }
        });
        if (!asset) break;
        last = asset._id;
        await check();
        try {
            const video = asset.url.endsWith('.mp4');
            const file = pathFor(asset.url);
            if (video) {
                const exists = await regular(file, true);
                const usable =
                    exists &&
                    (await checkSource(file, asset).then(
                        () => true,
                        (e) => {
                            if (e.code === 'ENOENT' || e.killed) throw e;
                            return false;
                        }
                    ));
                if (!usable) {
                    const state = await recoverVideo(
                        db,
                        asset,
                        tmp,
                        store,
                        apply,
                        regular,
                        copy,
                        check
                    );
                    report[state]++;
                    report.assets++;
                    continue;
                }
                await copy(assetKey(asset.url), Bun.file(file));
            } else await original(asset.url, (path) => checkSource(path, asset));
            report.rebuilt += await derivatives(asset, directory, copy);
            if (asset.deepZoom?.status === 'ready') {
                const plan = pyramidPlan(
                    String(asset._id),
                    asset.deepZoomJobId,
                    asset.deepZoom,
                    asset.deepZoom,
                    store
                )!;
                const archive = join(root, 'image-tiles', plan.sourceId + '.mbtiles');
                if (!(await regular(archive)))
                    throw Error('Missing Deep Zoom archive ' + plan.sourceId);
                const count = await publishTiles(
                    store,
                    archive,
                    plan.sourceId,
                    new AbortController().signal,
                    copy,
                    plan.levels
                );
                if (count !== plan.count)
                    throw Error('Incomplete Deep Zoom archive ' + plan.sourceId);
            }
        } catch (cause) {
            throw Error(
                'Cannot migrate library asset ' +
                    String(asset._id) +
                    '. Check the original asset and tile volumes and S3 bucket.',
                { cause }
            );
        }
        report.assets++;
        if (apply && (report.assets === 1 || report.assets % 25 === 0 || report.assets === total))
            console.info('[Upgrade] Shared media', report.assets, 'of', total, report);
    }
    await check();
    if (report.assets !== total) throw Error('Library changed during storage migration');
    return report;
}
