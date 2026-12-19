import { expect, test } from 'bun:test';

import { operationsCollections, projectLibraryCollections } from '@repo/db/project-library';
import { MongoClient, ObjectId } from 'mongodb';

import type { JobDocument } from '../lib/jobs/types';
import { jobDetail, processingPage } from './operations';

// Flow review 19: a job names its file and project in words; identifiers wait under Details.
test('a finished image text job says what it found, not its result code', () => {
    const job = (ocr: string) =>
        ({ type: 'recognize_image_text', status: 'completed', result: { ocr } }) as JobDocument;
    expect(jobDetail(job('empty'))).toBe('No text found');
    expect(jobDetail(job('indexed'))).toBe('Text read');
    expect(jobDetail(job('cached'))).toBe('Text already read');
    expect(jobDetail(job('skipped'))).toBe('Skipped');
});

const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');
test.skipIf(!uri)('every job names its file and project, and workers show no host', async () => {
    const client = new MongoClient(uri!);
    const db = client.db('processing_names_' + new ObjectId());
    try {
        const project = new ObjectId();
        await projectLibraryCollections(db).projects.insertOne({
            _id: project,
            name: 'Flow review atlas'
        });
        const tile = new ObjectId();
        await projectLibraryCollections(db).assets.insertMany([
            {
                _id: tile,
                projectId: project,
                name: 'tides.png',
                url: 'tides.webp',
                deletedAt: null
            },
            { projectId: project, name: 'flow-test.png', url: 'u1.png', deletedAt: null },
            { projectId: project, name: 'wave.webm', url: 'u2.mp4', deletedAt: null }
        ]);
        const now = new Date();
        const job = (type: string, payload: object) => ({
            type,
            payload,
            status: 'completed',
            attempts: 1,
            maxAttempts: 3,
            createdAt: now,
            updatedAt: now
        });
        await operationsCollections(db).jobs.insertMany([
            job('process_image_asset', { uploadId: 'u1', sourceFilename: 'u1.png' }),
            job('process_video_asset', { uploadId: 'u2', sourceFilename: 'u2.webm' }),
            job('process_image_tiles', { assetId: String(tile) }),
            job('recognize_image_text', { assetId: String(tile) })
        ]);
        await operationsCollections(db).workers.insertOne({
            _id: 'worker-1',
            pool: 'pool',
            host: '10.0.0.7',
            kind: 'media',
            slots: 1,
            seen: new Date()
        });
        const page = await processingPage(db, 'pool', { page: 0 }, true);
        expect(
            page.jobs
                .map((j) => [j.type, j.file, j.project])
                .sort((a, b) => a[0]!.localeCompare(b[0]!))
        ).toEqual([
            ['process_image_asset', 'flow-test.png', 'Flow review atlas'],
            ['process_image_tiles', 'tides.png', 'Flow review atlas'],
            ['process_video_asset', 'wave.webm', 'Flow review atlas'],
            ['recognize_image_text', 'tides.png', 'Flow review atlas']
        ]);
        // Without processing.manage, neither names nor the host are given.
        const viewer = await processingPage(db, 'pool', { page: 0 }, false);
        expect(viewer.jobs.every((j) => j.file === undefined && j.project === undefined)).toBe(
            true
        );
        expect(viewer.workers[0]?.host).toBeUndefined();
    } finally {
        await db.dropDatabase();
        await client.close();
    }
});
