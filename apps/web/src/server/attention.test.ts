import { expect, test } from 'bun:test';

import { projectLibraryCollections } from '@repo/db/project-library';
import { MongoClient, ObjectId } from 'mongodb';

import { contentSignals, indexContentSignals } from './attention';

const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');

test.skipIf(!uri)(
    'Needs attention counts failed media in use and Trash across projects, with the oldest of each (OPS-13)',
    async () => {
        const client = new MongoClient(uri!);
        const db = client.db('attention_' + new ObjectId());
        try {
            await indexContentSignals(db);
            const assets = projectLibraryCollections(db).assets;
            const failure = (at: number) => ({ code: 'unknown', jobId: null, at });
            const projectId = new ObjectId();
            await assets.insertMany([
                // Failed in a project, and failed in shared media: both count.
                { projectId, name: 'a.mp4', deletedAt: null, mediaFailure: failure(300) },
                { name: 'b.jpg', public: true, deletedAt: null, mediaFailure: failure(200) },
                // A removed failure is in Trash instead; an internal derivative never counts.
                { projectId, name: 'c.jpg', deletedAt: 50, mediaFailure: failure(100) },
                {
                    projectId,
                    name: 'd.jpg',
                    hidden: true,
                    deletedAt: null,
                    mediaFailure: failure(10)
                },
                // Healthy media, in use or in Trash.
                { projectId, name: 'e.jpg', deletedAt: null },
                { projectId, name: 'f.jpg', deletedAt: 80 }
            ]);
            expect(await contentSignals(db)).toEqual({
                failedMedia: { count: 2, since: 200 },
                trash: { count: 2, since: 50 }
            });
            const names = (await assets.listIndexes().toArray()).map((index) => index.name);
            expect(names).toEqual(expect.arrayContaining(['failedMedia', 'trashed']));
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);
