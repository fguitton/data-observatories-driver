import { expect, test } from 'bun:test';

import { MongoClient, ObjectId } from 'mongodb';

import { AssetsCollection } from './assets.collection';

const uri = process.env.LIBRARY_TEST_MONGO;
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');

test.skipIf(!uri)(
    'Needs attention counts a project’s own failed media, newest reason first (AUT-91)',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('failed_media_' + new ObjectId());
        try {
            const project = new ObjectId();
            const failure = (code: string, at: number) => ({ code, jobId: null, at });
            await db.collection('assets').insertMany([
                { projectId: project, name: 'old.mp4', mediaFailure: failure('timeout', 1) },
                { projectId: project, name: 'argo.nc', mediaFailure: failure('truncated', 3) },
                { projectId: project, name: 'ready.png' },
                { projectId: project, name: 'processing.mp4', mediaProcessing: true },
                // Removed, hidden and shared media are not this project's to fix here.
                {
                    projectId: project,
                    name: 'removed.png',
                    deletedAt: 2,
                    mediaFailure: failure('corrupt', 4)
                },
                {
                    projectId: project,
                    name: 'capture.png',
                    hidden: true,
                    mediaFailure: failure('corrupt', 5)
                },
                {
                    projectId: project,
                    name: 'logo.png',
                    public: true,
                    mediaFailure: failure('corrupt', 6)
                },
                {
                    projectId: new ObjectId(),
                    name: 'elsewhere.png',
                    mediaFailure: failure('corrupt', 7)
                }
            ]);
            const assets = new AssetsCollection(db);
            const failed = await assets.failedMedia(String(project));
            expect(failed.count).toBe(2);
            expect(failed.newest.map(({ name, code }) => [name, code])).toEqual([
                ['argo.nc', 'truncated'],
                ['old.mp4', 'timeout']
            ]);
            expect((await assets.failedMedia(String(project), 1)).newest).toHaveLength(1);
            expect(await assets.failedMedia(String(new ObjectId()))).toEqual({
                count: 0,
                newest: []
            });
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);
