import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { MongoClient, ObjectId } from 'mongodb';

import { createCollections } from './index';

const uri = process.env.VIZZY_TEST_MONGO;
test.skipIf(!uri)(
    'first writes upgrade, repair and fence project and signage schemas',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('upgrade_' + crypto.randomUUID().replaceAll('-', ''));
        try {
            const { projects, signageSlideshows } = createCollections(db);
            const rows = db.collection('projects');
            const insert = async (version: number) =>
                (await rows.insertOne({ _version: version, stages: [{ id: 'main' }] })).insertedId;
            const direct = await insert(2);
            await projects.update(direct, { name: 'updated' });
            expect(await rows.findOne({ _id: direct })).toMatchObject({
                _version: 3,
                workspaceVersion: 1,
                name: 'updated'
            });
            const stage = await insert(2);
            const head = new ObjectId();
            await Promise.all([
                projects.setStageHeadCommit(String(stage), 'main', String(head)),
                projects.update(stage, { name: 'edited' })
            ]);
            expect(await rows.findOne({ _id: stage })).toMatchObject({
                _version: 3,
                workspaceVersion: 1,
                name: 'edited',
                stages: [{ headCommitId: head, id: 'main' }]
            });
            await insert(3);
            expect(await projects.upgradeSchema()).toBe(1);
            expect(await projects.upgradeSchema(true)).toBe(1);
            expect(await projects.upgradeSchema(true)).toBe(0);
            const future = await insert(4);
            await assert.rejects(projects.update(future, { name: 'unsafe' }), /unsupported schema/);
            expect(await rows.findOne({ _id: future })).toEqual({
                _id: future,
                _version: 4,
                stages: [{ id: 'main' }]
            });
            const loop = await db
                .collection('signageSlideshows')
                .insertOne({ _version: 1, updatedAt: 22, entries: [] });
            await signageSlideshows.writeIf(
                String(loop.insertedId),
                { updatedAt: 22 },
                { updatedAt: 33 }
            );
            expect(
                await db.collection('signageSlideshows').findOne({ _id: loop.insertedId })
            ).toMatchObject({
                _version: 2,
                liveRevision: 22,
                updatedAt: 33,
                draft: { entries: [] }
            });
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);
