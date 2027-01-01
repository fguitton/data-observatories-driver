import { Database } from 'bun:sqlite';
import { test, expect } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { installation, storageMarkerKey } from '@repo/db/installation';
import { coordinateUpgrade } from '@repo/db/installation-upgrade';
import { operationsCollections, projectLibraryCollections } from '@repo/db/project-library';
import { planUpgrade } from '@repo/db/upgrade';
import { BSON, MongoClient, ObjectId } from 'mongodb';
import sharp from 'sharp';

import { backup, restore } from '../../tools/storage-archive';
import { createObjectStore } from '../lib/assetStorage';
import { storageGuard, verifyWorkerStorage } from '../lib/libraryIdentity';
import { beginStorageScan, storageReport } from './storageIntegrity';
import { upgradeRuntime } from './workspace/upgradeRuntime';

const uri = process.env.LIBRARY_TEST_MONGO ?? process.env.VIZZY_TEST_MONGO;

test.skipIf(!uri)(
    'first shared gateway verifies the library before cutover and resumes without replacing bytes',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('legacy_media_' + new ObjectId());
        const { assets } = projectLibraryCollections(db);
        // oxlint-disable-next-line repo/no-direct-db-collection -- Read the installation guard in the test database.
        const config = db.collection('config');
        const destination = () => config.findOne({ key: 'storage.destination' });
        const root = await mkdtemp(join(tmpdir(), 'vizzy-import-'));
        const dir = join(root, 'assets');
        const objects = new Map<string, Buffer>();
        let deny = true,
            weak = false;
        const server = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(req) {
                const key = new URL(req.url).pathname;
                if (deny) return new Response(null, { status: 403 });
                if (new URL(req.url).searchParams.has('list-type')) {
                    const contents = [...objects.entries()]
                        .filter(([name]) => name.startsWith(key + '/'))
                        .map(
                            ([name, data]) =>
                                '<Contents><Key>' +
                                name.slice(key.length + 1) +
                                '</Key><Size>' +
                                data.length +
                                '</Size><ETag>abc</ETag></Contents>'
                        )
                        .join('');
                    return new Response(
                        '<ListBucketResult><IsTruncated>false</IsTruncated>' +
                            contents +
                            '</ListBucketResult>'
                    );
                }
                if ((key === '/test/' || key === '/restored/') && req.method === 'HEAD')
                    return new Response(null);
                if (req.method === 'DELETE') {
                    objects.delete(key);
                    return new Response(null);
                }
                const existing = objects.get(key);
                if (req.method === 'PUT') {
                    if ((!weak && existing) || req.headers.get('if-none-match') !== '*')
                        return new Response(null, { status: 412 });
                    objects.set(key, Buffer.from(await req.arrayBuffer()));
                    return new Response(null);
                }
                if (existing && req.headers.get('Range') === 'bytes=0-29')
                    return new Response(Uint8Array.from(existing.subarray(0, 30)), {
                        status: 206,
                        headers: { 'Content-Range': 'bytes 0-29/' + existing.length }
                    });
                return existing
                    ? new Response(Uint8Array.from(existing), {
                          headers: { 'Content-Length': String(existing.length) }
                      })
                    : new Response(null, { status: 404 });
            }
        });
        try {
            const runtime = upgradeRuntime({
                APP_DATA_DIR: root,
                SERVER_DATABASE_URL: uri,
                SERVER_CONFIG_ENCRYPTION_KEY: 'test',
                SERVER_AUTH_SECRET: 'fixture',
                VIZZY_S3_ENDPOINT: server.url.origin,
                VIZZY_S3_BUCKET: 'test',
                VIZZY_S3_ACCESS_KEY: 'fixture',
                VIZZY_S3_SECRET_KEY: 'test'
            });
            const start = () => coordinateUpgrade(db, runtime);
            await assert.rejects(start(), /access denied/);
            expect(await destination()).toBeNull();
            deny = false;
            weak = true;
            await assert.rejects(start(), /incompatible/);
            expect(await destination()).toBeNull();
            expect(objects.size).toBe(0);
            weak = false;
            const original = await sharp({
                create: { width: 32, height: 12, channels: 3, background: 'red' }
            })
                .png()
                .toBuffer();
            await mkdir(dir);
            await writeFile(join(dir, 'photo.png'), original);
            await writeFile(join(dir, 'unrelated.bin'), 'private');
            await assets.insertOne({
                _version: 1,
                url: 'photo.png',
                size: original.length,
                sizes: [16]
            });
            await writeFile(join(dir, 'photo.png'), original.subarray(0, 12));
            await assert.rejects(start(), /Cannot migrate library asset/);
            expect(objects.size).toBe(0);
            await writeFile(join(dir, 'photo.png'), Buffer.alloc(original.length));
            await assert.rejects(start(), /Cannot migrate library asset/);
            expect(objects.size).toBe(0);
            await writeFile(join(dir, 'photo.png'), original);
            await writeFile(join(dir, 'photo_16.webp'), Buffer.alloc(0));
            const plan = await planUpgrade(db, undefined, runtime);
            expect(plan.mediaImport).toMatchObject({ assets: 1, missing: 2, rebuilt: 1 });
            expect(objects.size).toBe(0);

            const key = '/test/assets/photo.png';
            objects.set(key, Buffer.alloc(original.length));
            await assert.rejects(start(), /Cannot migrate library asset/);
            expect(await destination()).toBeNull();
            expect(objects.get(key)).toEqual(Buffer.alloc(original.length));
            objects.delete(key);
            await assets.insertOne({ _version: 1, url: 'second.png', previewUrl: 'poster.png' });
            await writeFile(join(dir, 'second.png'), original);
            await assert.rejects(start(), /Cannot migrate library asset/);
            expect(await destination()).toBeNull();
            expect(objects.get(key)).toEqual(original);
            await writeFile(join(dir, 'poster.png'), original);

            const video = Bun.which('ffmpeg') && Bun.which('ffprobe');
            let movie: Buffer | undefined;
            const jobs = operationsCollections(db).jobs;
            if (video) {
                const tmp = join(root, 'tmp');
                await mkdir(tmp);
                const path = join(dir, 'movie.mp4');
                execFileSync(
                    'ffmpeg',
                    [
                        '-v',
                        'error',
                        '-f',
                        'lavfi',
                        '-i',
                        'color=size=48x32:duration=1',
                        '-c:v',
                        'libx264',
                        path
                    ],
                    { windowsHide: true }
                );
                movie = Buffer.from(await Bun.file(path).arrayBuffer());
                await assets.insertMany([
                    { url: 'movie.mp4', previewUrl: 'movie.jpg', size: 999999 },
                    { url: 'broken.mp4', mediaFailed: true },
                    { url: 'missing.mp4', mediaFailed: true }
                ]);
                await writeFile(join(tmp, 'broken_raw.mov'), movie);
                await writeFile(join(dir, 'broken.mp4'), Buffer.alloc(0));
                await writeFile(join(dir, 'movie.jpg'), 'corrupt poster');
                await jobs.insertOne({
                    type: 'process_video_asset',
                    nodeId: 'legacy',
                    status: 'failed',
                    payload: {
                        uploadId: 'broken',
                        sourceFilename: 'broken_raw.mov',
                        sourceExt: '.mov',
                        duration: 1,
                        numericId: 1
                    }
                });
                const dry = await planUpgrade(db, undefined, runtime);
                expect(dry.mediaImport).toMatchObject({ queued: 1, unavailable: 1 });
                expect(await jobs.countDocuments({ status: 'queued' })).toBe(0);
            }
            const id = new ObjectId();
            const sourceId = 'img_' + id + '_v1';
            await assets.insertOne({
                _id: id,
                _version: 1,
                url: 'tiled.png',
                deepZoomJobId: String(id),
                deepZoom: {
                    status: 'ready',
                    width: 32,
                    height: 12,
                    schemaVersion: 1,
                    tiles: { format: 'webp', tileSize: 512, sourceId, maxZoom: 0 }
                }
            });
            await writeFile(join(dir, 'tiled.png'), original);
            await mkdir(join(root, 'image-tiles'));
            const file = join(root, 'image-tiles', sourceId + '.mbtiles');
            const tile = await sharp(original).webp().toBuffer();
            const local = upgradeRuntime({
                APP_DATA_DIR: root,
                SERVER_DATABASE_URL: uri,
                SERVER_AUTH_SECRET: 'fixture',
                SERVER_CONFIG_ENCRYPTION_KEY: 'test',
                IMAGE_MARTIN_URL: 'http://localhost:3300'
            });
            await assert.rejects(local.checkLocalTiles!(db), /Mount the original/);
            const archive = new Database(file);
            try {
                archive.run('CREATE TABLE metadata (name TEXT,value TEXT)');
                archive.run(
                    'CREATE TABLE tiles (zoom_level INTEGER,tile_column INTEGER,tile_row INTEGER,tile_data BLOB)'
                );
                archive.prepare("INSERT INTO metadata VALUES('name',?)").run(sourceId);
            } finally {
                archive.close();
            }
            await assert.rejects(start(), /Cannot migrate library asset/);
            expect(await destination()).toBeNull();
            const fixed = new Database(file);
            try {
                fixed.prepare('INSERT INTO tiles VALUES(0,0,0,?)').run(tile);
            } finally {
                fixed.close();
            }
            await local.checkLocalTiles!(db);
            const other = upgradeRuntime({ ...runtime.settings, VIZZY_S3_BUCKET: 'restored' });
            for (const wrong of [other, local]) {
                await assert.rejects(coordinateUpgrade(db, wrong), /original storage destination/);
                expect((await planUpgrade(db, undefined, wrong)).failures.join(' ')).toContain(
                    'original storage destination'
                );
                expect(await destination()).toBeNull();
            }
            if (movie) {
                await installation(db).updateOne(
                    {},
                    { $set: { target: 6 }, $unset: { pendingDestination: '' } }
                );
                await assert.rejects(coordinateUpgrade(db, local), /original storage destination/);
            }
            await Promise.all([start(), start()]);
            expect((await destination())?.value).toMatch(/^s3:/);
            expect(objects.get('/test/tiles/' + sourceId + '/0/0/0.webp')).toEqual(tile);
            expect(objects.get('/test/assets/second.png')).toEqual(original);
            expect(objects.get('/test/assets/poster.png')).toEqual(original);
            expect((await sharp(objects.get('/test/assets/photo_16.webp')).metadata()).width).toBe(
                16
            );
            if (movie) {
                expect(objects.get('/test/video-inputs/broken_raw.mov')).toEqual(movie);
                expect((await sharp(objects.get('/test/assets/movie.jpg')).metadata()).format).toBe(
                    'jpeg'
                );
                expect(
                    await jobs.countDocuments({ status: 'queued', 'payload.pooled': true })
                ).toBe(1);
                expect((await assets.findOne({ url: 'missing.mp4' }))?.mediaFailure.code).toBe(
                    'source-missing'
                );
            }
            expect(objects.size).toBe(movie ? 10 : 7);
            await assets.insertOne({
                _version: 2,
                url: 'full.webp',
                size: tile.length,
                sizes: [32]
            });
            objects.set('/test/assets/full.webp', tile);
            const marker = '/test/' + storageMarkerKey;
            const savedIdentity = objects.get(marker)!;
            expect((await installation(db).findOne({}))?.storageIdentity).toBe(
                savedIdentity.toString()
            );
            const shared = createObjectStore(runtime.settings)!;
            const orphan = await assets.insertOne({
                _version: 2,
                url: 'orphan.mp4',
                mediaProcessing: true,
                public: true
            });
            await assert.rejects(
                backup(db, runtime.settings, join(root, 'orphan')),
                /missing assets\/orphan/
            );
            const { scanMedia } = await import('./storageIntegrity');
            expect((await scanMedia(db, shared, async () => {})).examples).toContain(
                'assets/orphan.mp4'
            );
            await assets.deleteOne({ _id: orphan.insertedId });
            const foreign = await jobs.insertOne({
                nodeId: 'media:' + crypto.randomUUID(),
                type: 'recognize_image_text',
                status: 'queued',
                payload: {}
            });
            await assert.rejects(start(), /another storage pool/);
            await jobs.deleteOne({ _id: foreign.insertedId });
            {
                const { indexUpload } = await import('./workspace/library');
                const { assetReader } = await import('../lib/assetStorage');
                const _id = new ObjectId(),
                    projectId = new ObjectId();
                const row = {
                    _id,
                    projectId,
                    id: String(_id),
                    name: 'Picture',
                    createdBy: 'fixture',
                    createdAt: Date.now(),
                    url: 'indexed.png',
                    size: original.length,
                    mimeType: 'image/png',
                    _version: 2
                };
                await writeFile(join(dir, row.url), original);
                const snap = await indexUpload(
                    { ...row, projectId: String(projectId) },
                    assetReader(dir, null)
                );
                const bytes = Buffer.from(JSON.stringify(snap));
                const hash = (data: Buffer | string) =>
                    createHash('sha256').update(data).digest('hex');
                const index = hash(bytes);
                const address = '/test/workspaces/' + projectId + '/objects/' + index;
                await assets.insertOne({ ...row, mediaIndex: { version: snap.version, index } });
                const image = '/test/assets/indexed.png';
                objects.set(image, original);
                expect((await scanMedia(db, shared, async () => {})).issues).toBe(1);
                objects.set(address, bytes);
                expect((await scanMedia(db, shared, async () => {}, true)).examples).toEqual([]);
                const damaged = Buffer.from(original);
                damaged[50] = damaged[50]! ^ 1;
                objects.set(image, damaged);
                expect((await scanMedia(db, shared, async () => {})).issues).toBe(0);
                expect((await scanMedia(db, shared, async () => {}, true)).issues).toBe(1);
                await assert.rejects(
                    backup(db, runtime.settings, join(root, 'same-length')),
                    /Indexed media content mismatch/
                );
                objects.set(image, original);
                const path = join(root, 'indexed');
                await backup(db, runtime.settings, path);
                const manifestPath = join(path, 'manifest.json');
                const manifest = JSON.parse(await Bun.file(manifestPath).text());
                const pos = manifest.entries.findIndex(
                    (e: { name: string }) => e.name === 'assets/indexed.png'
                );
                await writeFile(join(path, pos + '.bin'), damaged);
                manifest.entries[pos].hash = hash(damaged);
                const raw = JSON.stringify(manifest);
                await writeFile(manifestPath, raw);
                const empty = client.db('damaged_' + new ObjectId());
                await assert.rejects(
                    restore(empty, other.settings, path, hash(raw)),
                    /Indexed media content mismatch/
                );
                expect(await empty.listCollections().toArray()).toHaveLength(0);
                expect([...objects.keys()].some((key) => key.startsWith('/restored/'))).toBeFalse();
                await assets.deleteOne({ _id });
                objects.delete(address);
                objects.delete(image);
            }
            const panel = () => storageReport(db, shared);
            const scan = async () => {
                const result = await beginStorageScan(db, shared);
                expect(result).toBeDefined();
                await result!.done;
                return panel();
            };
            expect(await scan()).toMatchObject({
                verified: true,
                scan: { status: 'complete', issues: 0 }
            });
            const tilePath = '/test/tiles/' + sourceId + '/0/0/0.webp';
            objects.delete(tilePath);
            objects.set(key, Buffer.alloc(2));
            expect(await scan()).toMatchObject({
                verified: true,
                scan: { status: 'complete', issues: 2 }
            });
            objects.set(tilePath, tile);
            objects.set(key, original);
            await installation(db).updateOne({}, { $set: { 'storageScan.status': 'running' } });
            expect(await beginStorageScan(db, shared)).toBeUndefined();
            await installation(db).updateOne(
                {},
                { $set: { 'storageScan.updatedAt': new Date(0) } }
            );
            expect((await panel())?.scan?.status).toBe('interrupted');
            expect((await scan())?.scan?.issues).toBe(0);
            let calls = 0,
                now = 0;
            const check = storageGuard(
                () => {
                    calls++;
                    return verifyWorkerStorage(db, shared, dir);
                },
                () => now
            );
            await Promise.all([check(), check(), check()]);
            expect(calls).toBe(1);
            objects.set(marker, Buffer.from(crypto.randomUUID()));
            await assert.rejects(planUpgrade(db, undefined, runtime), /library identity/);
            await check();
            await assert.rejects(check(true), /library identity/);
            await assert.rejects(check(), /library identity/);
            expect(calls).toBe(2);
            await assert.rejects(start(), /library identity/);
            expect((await panel())?.verified).toBe(false);
            await assert.rejects(
                backup(db, runtime.settings, join(root, 'bad-identity')),
                /identity mismatch/
            );
            objects.set(marker, savedIdentity);
            now = 2001;
            await check();
            expect(calls).toBe(3);
            expect(await Bun.file(join(dir, 'photo.png')).arrayBuffer()).toEqual(
                Uint8Array.from(original).buffer
            );
            // A snapshot without its coordinator cannot be treated as a first upgrade.
            const installed = (await installation(db).findOne({}))!;
            await installation(db).deleteOne({});
            await assert.rejects(
                backup(db, runtime.settings, join(root, 'no-state')),
                /missing installation/
            );
            const saved = new Map(objects);
            objects.clear();
            await assert.rejects(start(), /Missing installation record/);
            expect(objects.size).toBe(0);
            expect(await installation(db).findOne({})).toBeNull();
            for (const [name, body] of saved) objects.set(name, body);
            await installation(db).insertOne(installed);
            objects.set(key, original.subarray(0, 3));
            await assert.rejects(
                backup(db, runtime.settings, join(root, 'short-image')),
                /media length/
            );
            objects.delete(key);
            await assets.updateOne({ url: 'photo.png' }, { $set: { mediaProcessing: true } });
            await assert.rejects(
                backup(db, runtime.settings, join(root, 'missing-image')),
                /missing assets/
            );
            await assets.updateOne({ url: 'photo.png' }, { $unset: { mediaProcessing: '' } });
            objects.set(key, original);
            objects.set(tilePath, Buffer.alloc(3));
            await assert.rejects(
                backup(db, runtime.settings, join(root, 'short-tile')),
                /media length/
            );
            objects.set(tilePath, tile);
            const pool = (r: typeof runtime) =>
                'media:' + createHash('sha256').update(r.namespace(r.settings)!).digest('hex');
            const sourcePool = pool(runtime),
                targetPool = pool(other);
            await jobs.insertMany([
                {
                    nodeId: sourcePool,
                    type: 'process_image_asset',
                    status: 'running',
                    leaseOwner: 'previous',
                    leaseUntil: new Date(Date.now() + 30000),
                    attempts: 2,
                    payload: { sourceFilename: 'photo.png' }
                },
                { nodeId: sourcePool, type: 'recognize_image_text', status: 'queued', payload: {} },
                {
                    nodeId: sourcePool,
                    type: 'process_video_asset',
                    status: 'completed',
                    payload: { pooled: true }
                }
            ]);
            const pendingTiles = ['old', 'retained'].map((nodeId) => ({
                nodeId,
                type: 'process_image_tiles',
                status: 'queued'
            }));
            await jobs.insertMany(pendingTiles);
            await assert.rejects(start(), /IMAGE_DEEP_ZOOM_NODE_ID/);
            runtime.settings.IMAGE_DEEP_ZOOM_NODE_ID = 'old';
            runtime.settings.IMAGE_DEEP_ZOOM_POOL_IDS = 'retained';
            await start();
            const target = client.db('restored_' + new ObjectId());
            try {
                // oxlint-disable-next-line repo/no-direct-db-collection -- Exercise physical audit index metadata.
                const audits = db.collection('audits');
                const ttl = 'audits_expireAt_ttl';
                await audits.createIndex({ expireAt: 1 }, { name: ttl, expireAfterSeconds: 0 }, {});
                await assert.rejects(
                    backup(db, runtime.settings, join(root, 'expiry')),
                    /legacy audit expiry/
                );
                await audits.dropIndex(ttl);
                const archivePath = join(root, 'archive');
                const digest = await backup(db, runtime.settings, archivePath);
                // Re-sign an internally damaged snapshot to exercise coverage independently of checksum verification.
                const manifestPath = join(archivePath, 'manifest.json');
                const raw = await Bun.file(manifestPath).text();
                const manifest = JSON.parse(raw);
                const index = manifest.entries.findIndex(
                    (e: { name: string }) => e.name === 'assets/photo.png'
                );
                expect(index).toBeGreaterThanOrEqual(0);
                const file = join(archivePath, index + '.bin');
                const short = original.subarray(0, 3);
                await writeFile(file, short);
                const hash = (data: Buffer | string) =>
                    createHash('sha256').update(data).digest('hex');
                manifest.entries[index].hash = hash(short);
                const damaged = JSON.stringify(manifest);
                await writeFile(manifestPath, damaged);
                await assert.rejects(
                    restore(target, other.settings, archivePath, hash(damaged)),
                    /media length/
                );
                expect([...objects.keys()].some((key) => key.startsWith('/restored/'))).toBeFalse();
                expect(await target.listCollections().toArray()).toHaveLength(0);
                await writeFile(file, original);
                await writeFile(manifestPath, raw);
                await assert.rejects(
                    restore(target, other.settings, archivePath, digest),
                    /Missing restored tile worker pool/
                );
                expect([...objects.keys()].some((key) => key.startsWith('/restored/'))).toBeFalse();
                other.settings.IMAGE_DEEP_ZOOM_NODE_ID = 'new';
                other.settings.IMAGE_DEEP_ZOOM_POOL_IDS = 'retained';
                const old = JSON.parse(raw);
                const audit = old.entries.find((e: { name: string }) => e.name === 'audits');
                const meta = BSON.deserialize(Buffer.from(audit.metadata, 'base64'));
                const inject = async (name: string) => {
                    audit.metadata = Buffer.from(
                        BSON.serialize({
                            ...meta,
                            indexes: [
                                ...meta.indexes,
                                { name, key: { expireAt: 1 }, expireAfterSeconds: 0 }
                            ]
                        })
                    ).toString('base64');
                    const json = JSON.stringify(old);
                    await writeFile(manifestPath, json);
                    await restore(target, other.settings, archivePath, hash(json));
                };
                await assert.rejects(inject('custom'), /custom audit expiry/);
                expect(await target.listCollections().toArray()).toHaveLength(0);
                expect([...objects.keys()].some((key) => key.startsWith('/restored/'))).toBeFalse();
                await inject(ttl);
                // oxlint-disable-next-line repo/no-direct-db-collection -- Inspect restored physical indexes.
                expect(await target.collection('audits').indexExists(ttl)).toBe(false);
                await coordinateUpgrade(target, other);
                expect((await installation(target).findOne({}))?.storageScan).toBeUndefined();
                expect(objects.get('/restored/' + storageMarkerKey)).toEqual(savedIdentity);
                const restored = operationsCollections(target).jobs;
                expect(
                    (await restored.distinct('nodeId', { type: 'process_image_tiles' })).sort(
                        (a, b) => a.localeCompare(b)
                    )
                ).toEqual(['new', 'retained']);
                expect(await restored.countDocuments({ nodeId: sourcePool })).toBe(0);
                expect(
                    await restored.countDocuments({ nodeId: targetPool, status: 'queued' })
                ).toBe(movie ? 3 : 2);
                expect(await restored.findOne({ type: 'process_image_asset' })).toMatchObject({
                    attempts: 1,
                    status: 'queued',
                    runAfter: new Date(0)
                });
                expect(await restored.countDocuments({ leaseOwner: { $exists: true } })).toBe(0);
                expect(
                    await restored.countDocuments({ nodeId: targetPool, status: 'completed' })
                ).toBe(1);
                if (movie)
                    expect(objects.get('/restored/video-inputs/broken_raw.mov')).toEqual(movie);
            } finally {
                await target.dropDatabase();
            }
            deny = true;
            await assert.rejects(start(), /access denied/);
            deny = false;
            await rm(dir, { recursive: true, force: true, maxRetries: 4 });
            await start();
            const savedBucket = new Map(objects);
            objects.clear();
            await assert.rejects(start(), /library identity/);
            await assert.rejects(
                coordinateUpgrade(db, runtime, { force: true }),
                /library identity/
            );
            expect(objects.size).toBe(0);
            for (const [name, body] of savedBucket) objects.set(name, body);
            await start();
            // A pinned V6 bucket must pass its inventory before it receives its first identity.
            await installation(db).updateOne(
                {},
                { $set: { version: 6, target: 6 }, $unset: { storageIdentity: '' } }
            );
            objects.delete(marker);
            objects.delete(tilePath);
            await assert.rejects(start(), /Repair missing or damaged/);
            expect(objects.has(marker)).toBe(false);
            objects.set(tilePath, tile);
            await start();
            expect((await panel())?.verified).toBe(true);
        } finally {
            server.stop(true);
            await db.dropDatabase();
            await client.close();
            await rm(root, { recursive: true, force: true, maxRetries: 4 });
        }
    },
    90000
);

test.skipIf(!uri)(
    'local upgrade checks ordinary media before pinning the volume and rejects a replacement',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('local_media_' + new ObjectId());
        const { assets } = projectLibraryCollections(db);
        const root = await mkdtemp(join(tmpdir(), 'vizzy-local-'));
        const dir = join(root, 'assets');
        const runtime = upgradeRuntime({
            APP_DATA_DIR: root,
            SERVER_DATABASE_URL: uri,
            SERVER_CONFIG_ENCRYPTION_KEY: 'fixture',
            SERVER_AUTH_SECRET: 'fixture'
        });
        const start = () => coordinateUpgrade(db, runtime);
        try {
            await assets.insertMany([
                { _version: 1, url: 'photo.png', size: 3 },
                { _version: 1, url: 'clip.mp4', size: 100 }
            ]);
            await assert.rejects(planUpgrade(db, undefined, runtime), /photo.png/);
            await assert.rejects(start(), /clip.mp4/);
            await mkdir(dir);
            await writeFile(join(dir, 'photo.png'), 'abc');
            const clip = join(dir, 'clip.mp4');
            await writeFile(clip, 'bad');
            await assert.rejects(start(), /Invalid local video/);
            if (Bun.which('ffmpeg') && Bun.which('ffprobe')) {
                execFileSync(
                    'ffmpeg',
                    [
                        '-v',
                        'error',
                        '-y',
                        '-f',
                        'lavfi',
                        '-i',
                        'color=size=48x32:duration=1',
                        '-c:v',
                        'libx264',
                        clip
                    ],
                    { windowsHide: true }
                );
                await assets.updateOne(
                    { url: 'clip.mp4' },
                    { $set: { previewUrl: 'clip.jpg', sizes: [16] } }
                );
                await writeFile(join(dir, 'clip_16.webp'), 'broken');
                await planUpgrade(db, undefined, runtime);
                expect(await Bun.file(join(dir, 'clip.jpg')).exists()).toBeFalse();
                expect(await readFile(join(dir, 'clip_16.webp'), 'utf8')).toBe('broken');
                await start();
                expect((await sharp(await readFile(join(dir, 'clip.jpg'))).metadata()).format).toBe(
                    'jpeg'
                );
                expect(
                    (await sharp(await readFile(join(dir, 'clip_16.webp'))).metadata()).width
                ).toBe(16);
            } else await assets.deleteOne({ url: 'clip.mp4' });
            await start();
            await verifyWorkerStorage(db, null, dir);
            const pool = await installation(db).findOne({});
            expect(pool?.localPool).toMatch(/^media:/);
            const jobs = operationsCollections(db).jobs;
            const job = {
                nodeId: pool!.localPool,
                type: 'process_image_asset',
                status: 'queued',
                payload: { sourceFilename: 'photo.png' }
            };
            await jobs.insertOne({ ...job });
            await installation(db).updateOne({}, { $unset: { localPool: '' } });
            await rm(join(dir, '.vizzy-pool'));
            const second = await jobs.insertOne({ ...job, nodeId: 'media:' + crypto.randomUUID() });
            await assert.rejects(start(), /Conflicting media pools/);
            expect(await Bun.file(join(dir, '.vizzy-pool')).exists()).toBeFalse();
            await jobs.deleteOne({ _id: second.insertedId });
            await start();
            expect((await installation(db).findOne({}))?.localPool).toBe(pool?.localPool);
            await verifyWorkerStorage(db, null, dir);
            await writeFile(join(dir, '.vizzy-pool'), crypto.randomUUID());
            await assert.rejects(start(), /Local media pool mismatch/);
            await assert.rejects(verifyWorkerStorage(db, null, dir), /Local media pool mismatch/);
            await rm(join(dir, '.vizzy-pool'));
            await assert.rejects(start(), /Local media pool mismatch/);
            expect(await Bun.file(join(dir, '.vizzy-pool')).exists()).toBe(false);
        } finally {
            await db.dropDatabase();
            await client.close();
            // Release libvips' cached file handles before removing derivatives on Windows.
            if (process.platform === 'win32') {
                const { memory, files, items } = sharp.cache();
                sharp.cache(false);
                sharp.cache({ memory: memory.max, files: files.max, items: items.max });
            }
            await rm(root, { recursive: true, force: true, maxRetries: 4 });
        }
    },
    60000
);
