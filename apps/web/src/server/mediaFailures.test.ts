import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { operationsCollections, projectLibraryCollections } from '@repo/db/project-library';
import { MongoClient, ObjectId } from 'mongodb';

import { jobFailure, reconcileMedia } from '../lib/jobs/mediaReconcile';
import type { JobDocument } from '../lib/jobs/types';
import { canPlaceAsset, mediaStateHeaders, type AssetLibraryAsset } from '../lib/mediaUtils';
import { recordMediaFailures } from './mediaFailures';
import { retryJob } from './operations';
import { failedJobOf } from './processingRetry';

const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');

test.skipIf(!uri)(
    'a failed upload stores why, its retry clears it, and older failures migrate (AUT-54)',
    async () => {
        const client = new MongoClient(uri!);
        const db = client.db('media_failures_' + new ObjectId());
        const dir = await mkdtemp(join(tmpdir(), 'media-failures-'));
        try {
            const assets = projectLibraryCollections(db).assets;
            const jobs = operationsCollections(db).jobs;
            const projectId = new ObjectId();
            const upload = (url: string) =>
                assets.insertOne({ projectId, name: url, url, mediaProcessing: true });
            await upload('cut.jpg');
            await upload('clip.mp4');
            const image = await jobs.insertOne({
                nodeId: 'pool',
                type: 'process_image_asset',
                payload: { uploadId: 'cut', sourceFilename: 'cut.jpg' },
                status: 'failed',
                error: 'VipsJpeg: premature end of JPEG image',
                completedAt: new Date()
            });
            const video = await jobs.insertOne({
                nodeId: 'pool',
                type: 'process_video_asset',
                payload: { uploadId: 'clip' },
                status: 'stalled',
                completedAt: new Date()
            });
            await reconcileMedia(db, ['pool'], dir);

            const cut = await assets.findOne({ url: 'cut.jpg' });
            expect(cut?.mediaFailure).toMatchObject({
                code: 'truncated',
                jobId: String(image.insertedId)
            });
            expect(cut?.mediaProcessing).toBeUndefined();
            expect((await assets.findOne({ url: 'clip.mp4' }))?.mediaFailure).toMatchObject({
                code: 'worker-interrupted',
                jobId: String(video.insertedId)
            });
            // The stored job is the one a retry queues again.
            const owner = { createdBy: '', projectId: '', mediaFailure: cut!.mediaFailure };
            expect(await failedJobOf(db, owner)).toBe(String(image.insertedId));
            await retryJob(db, String(image.insertedId));
            const retried = await assets.findOne({ url: 'cut.jpg' });
            expect(retried?.mediaFailure).toBeUndefined();
            expect(retried?.mediaProcessing).toBe(true);

            // A blocking upload stores the failure on the row it creates; the sweep only
            // acknowledges that job instead of backing off for a day.
            const blocked = await jobs.insertOne({
                nodeId: 'pool',
                type: 'process_image_asset',
                payload: { uploadId: 'short', sourceFilename: 'short.png' },
                status: 'failed',
                error: 'media-failure:truncated: no IEND chunk',
                completedAt: new Date()
            });
            const job = await operationsCollections<JobDocument>(db).jobs.findOne({
                _id: blocked.insertedId
            });
            const stored = jobFailure(job!);
            expect(stored).toMatchObject({ code: 'truncated', jobId: String(blocked.insertedId) });
            await assets.insertOne({ projectId, url: 'short.png', mediaFailure: stored });
            await reconcileMedia(db, ['pool'], dir);
            expect(await jobs.findOne({ _id: blocked.insertedId })).toMatchObject({
                assetStateReconciled: true
            });
            expect((await assets.findOne({ url: 'short.png' }))?.mediaFailure).toEqual(stored);

            // Failures stored before AUT-54: a boolean, and a deep-zoom status with free text.
            const tile = new ObjectId();
            await jobs.insertOne({
                _id: tile,
                type: 'process_image_tiles',
                payload: { assetId: String(tile) },
                status: 'failed',
                error: 'Input file contains unsupported image format'
            });
            await assets.insertMany([
                { projectId, url: 'old.png', mediaFailed: true },
                {
                    _id: tile,
                    projectId,
                    url: 'big.tif',
                    deepZoomJobId: String(tile),
                    deepZoom: {
                        schemaVersion: 1,
                        width: 9000,
                        height: 9000,
                        status: 'failed',
                        error: 'Couldn’t prepare this image for displays.'
                    }
                },
                { projectId, url: 'fine.png', mediaFailed: false }
            ]);
            expect(await recordMediaFailures(db)).toBe(3);
            expect(await assets.findOne({ url: 'old.png' })).toMatchObject({
                mediaFailure: { code: 'unknown', jobId: null }
            });
            const big = await assets.findOne({ url: 'big.tif' });
            expect(big?.mediaFailure).toMatchObject({ code: 'unsupported', jobId: String(tile) });
            expect(big?.deepZoom).toEqual({
                schemaVersion: 1,
                width: 9000,
                height: 9000,
                status: 'queued'
            });
            const fine = await assets.findOne({ url: 'fine.png' });
            expect(fine && 'mediaFailed' in fine).toBe(false);
            expect(fine?.mediaFailure).toBeUndefined();
            expect(await assets.countDocuments({ mediaFailed: { $exists: true } })).toBe(0);
            expect(await recordMediaFailures(db)).toBe(0);
        } finally {
            await db.dropDatabase();
            await client.close();
            await rm(dir, { recursive: true, force: true });
        }
    }
);

test.skipIf(!uri)('a failure stored in the old format reads as failed, not ready', async () => {
    const client = new MongoClient(uri!);
    const db = client.db('media_failures_' + new ObjectId());
    try {
        const assets = projectLibraryCollections(db).assets;
        const projectId = new ObjectId();
        await assets.insertMany([
            { projectId, name: 'old.png', url: 'old.png', mediaFailed: true },
            {
                projectId,
                name: 'big.tif',
                url: 'big.tif',
                previewUrl: 'big.webp',
                deepZoom: {
                    schemaVersion: 1,
                    width: 9000,
                    height: 9000,
                    status: 'failed',
                    error: 'Couldn’t prepare this image for displays.'
                }
            }
        ]);
        await recordMediaFailures(db);
        for (const url of ['old.png', 'big.tif']) {
            const asset = await assets.findOne<AssetLibraryAsset>({ url });
            expect(mediaStateHeaders(asset!)['X-Vizzy-Media-State']).toBe('failed');
            expect(canPlaceAsset(asset!)).toBe(false);
        }
    } finally {
        await db.dropDatabase();
        await client.close();
    }
});
