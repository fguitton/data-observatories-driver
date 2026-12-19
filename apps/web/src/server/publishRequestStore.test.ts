import { expect, test } from 'bun:test';

import { MongoClient, ObjectId } from 'mongodb';

import { answerRequests, type StoredPublishRequest } from './publishRequestStore';

const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');

test.skipIf(!uri)(
    'publishing a format tells each person who asked for it, once, and closes their requests (row 26)',
    async () => {
        const client = new MongoClient(uri!);
        const db = client.db('requests_' + new ObjectId());
        try {
            // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
            const requests = db.collection<StoredPublishRequest>('publishRequests');
            const request = (email: string, stageId = 'wide') => ({
                _id: new ObjectId(),
                projectId: 'p1',
                projectName: 'Tides',
                stageId,
                format: 'Wide (16 by 4 screens)',
                version: 'Version 3',
                versionId: 'v3',
                from: { email },
                at: new Date()
            });
            await requests.insertMany([
                request('lena@x.test'),
                request('lena@x.test'),
                request('tom@x.test'),
                request('tom@x.test', 'tall')
            ]);
            const sent: [string, string][] = [];
            const published = {
                projectId: 'p1',
                stageId: 'wide',
                by: 'Amira',
                version: 'Version 3',
                origin: 'http://localhost:3685'
            };
            const send = async (to: string, mail: { subject: string }) =>
                void sent.push([to, mail.subject]);
            expect(await answerRequests(requests, send, published)).toEqual([
                'lena@x.test',
                'tom@x.test'
            ]);
            expect(sent).toEqual([
                ['lena@x.test', 'Tides is published'],
                ['tom@x.test', 'Tides is published']
            ]);
            // Answered requests are not answered again; the other format's request stays open.
            expect(await answerRequests(requests, send, published)).toEqual([]);
            expect(await requests.countDocuments({ publishedAt: { $exists: false } })).toBe(1);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);
