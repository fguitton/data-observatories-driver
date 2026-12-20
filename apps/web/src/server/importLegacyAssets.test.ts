import { Database } from 'bun:sqlite';
import { test, expect } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { coordinateUpgrade } from '@repo/db/installation-upgrade';
import { projectLibraryCollections } from '@repo/db/project-library';
import { planUpgrade } from '@repo/db/upgrade';
import { MongoClient, ObjectId } from 'mongodb';
import sharp from 'sharp';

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
        const server = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(req) {
                const key = new URL(req.url).pathname;
                const existing = objects.get(key);
                if (req.method === 'PUT') {
                    if (existing || req.headers.get('if-none-match') !== '*')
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
            await Promise.all([start(), start()]);
            expect((await destination())?.value).toMatch(/^s3:/);
            expect(objects.get('/test/tiles/' + sourceId + '/0/0/0.webp')).toEqual(tile);
            expect(objects.get('/test/assets/second.png')).toEqual(original);
            expect(objects.get('/test/assets/poster.png')).toEqual(original);
            expect((await sharp(objects.get('/test/assets/photo_16.webp')).metadata()).width).toBe(
                16
            );
            expect(objects.size).toBe(6);
            expect(await Bun.file(join(dir, 'photo.png')).arrayBuffer()).toEqual(
                Uint8Array.from(original).buffer
            );
            await rm(dir, { recursive: true, force: true, maxRetries: 4 });
            await start();
        } finally {
            server.stop(true);
            await db.dropDatabase();
            await client.close();
            await rm(root, { recursive: true, force: true, maxRetries: 4 });
        }
    },
    30000
);
