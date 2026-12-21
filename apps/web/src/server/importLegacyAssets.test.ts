import { Database } from 'bun:sqlite';
import { test, expect } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { installation } from '@repo/db/installation';
import { coordinateUpgrade } from '@repo/db/installation-upgrade';
import { operationsCollections, projectLibraryCollections } from '@repo/db/project-library';
import { planUpgrade } from '@repo/db/upgrade';
import { MongoClient, ObjectId } from 'mongodb';
import sharp from 'sharp';

import { backup, restore } from '../../tools/storage-archive';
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
                archive.exec(
                    'CREATE TABLE metadata (name TEXT,value TEXT); CREATE TABLE tiles (zoom_level INTEGER,tile_column INTEGER,tile_row INTEGER,tile_data BLOB)'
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
            expect(objects.size).toBe(movie ? 9 : 6);
            expect(await Bun.file(join(dir, 'photo.png')).arrayBuffer()).toEqual(
                Uint8Array.from(original).buffer
            );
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
            const target = client.db('restored_' + new ObjectId());
            try {
                const archivePath = join(root, 'archive');
                const digest = await backup(db, runtime.settings, archivePath);
                await restore(target, other.settings, archivePath, digest);
                await coordinateUpgrade(target, other);
                const restored = operationsCollections(target).jobs;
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
        } finally {
            server.stop(true);
            await db.dropDatabase();
            await client.close();
            await rm(root, { recursive: true, force: true, maxRetries: 4 });
        }
    },
    90000
);
