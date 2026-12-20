import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { MongoClient, ObjectId } from 'mongodb';

import { ProjectsCollection, createCollections } from './index';
import { applyUpgrade, planUpgrade } from './upgrade';

const uri = process.env.VIZZY_TEST_MONGO ?? process.env.LIBRARY_TEST_MONGO;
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
            class MissingStep extends ProjectsCollection {
                protected readonly migrations = {};
            }
            const direct = await insert(2);
            await assert.rejects(
                new MissingStep(db).update(direct, { name: 'unsafe' }),
                /missing migration/
            );
            expect(await rows.findOne({ _id: direct })).toEqual({
                _id: direct,
                _version: 2,
                stages: [{ id: 'main' }]
            });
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
                _version: 3,
                liveRevision: 22,
                updatedAt: 33,
                schedule: [],
                draft: { entries: [], schedule: [] }
            });
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);

test.skipIf(!uri)(
    'preflight refuses writes, numbers before compaction and resumes safely',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('offline_' + crypto.randomUUID().replaceAll('-', ''));
        try {
            const projectId = new ObjectId(),
                published = new ObjectId(),
                historical = new ObjectId(),
                head = new ObjectId();
            const project = {
                _id: projectId,
                _version: 2,
                defaultStageId: 'main',
                stages: [{ id: 'main', publishedCommitId: published, headCommitId: head }]
            };
            await db.collection('projects').insertOne({ ...project });
            const content = {
                slides: [{ id: 'title', layers: [{ type: 'background', backgroundType: 'solid' }] }]
            };
            await db.collection('commits').insertMany(
                [historical, published, head].map((_id, i) => ({
                    _id,
                    projectId,
                    stageId: 'main',
                    createdAt: i + 2,
                    content,
                    _version: 3,
                    isMutableHead: _id === head
                }))
            );
            await db.collection('audits').insertOne({
                _version: 2,
                createdAt: 1,
                action: 'STAGE_PUBLISHED',
                changes: { publishedCommitId: String(historical) }
            });
            await db.collection('walls').insertOne({
                _version: 2,
                wallId: 'broken',
                boundProjectId: String(projectId),
                boundSource: 'gallery'
            });
            await assert.rejects(applyUpgrade(db), /Incomplete binding/);
            expect(await db.collection('projects').findOne({})).toEqual(project);
            await db.collection('walls').deleteOne({ wallId: 'broken' });
            expect(await planUpgrade(db)).toMatchObject({
                releases: 2,
                protectedBackgrounds: 2,
                workingCopies: 1
            });
            const first = await applyUpgrade(db);
            expect(first).toMatchObject({ releases: 0, workingCopies: 1 });
            const compacted = await applyUpgrade(db, true);
            expect(compacted.workingCopies).toBe(0);
            expect(await applyUpgrade(db, true)).toEqual(compacted);
            expect(await db.collection('commits').findOne({ _id: historical })).toMatchObject({
                releaseNumber: 1,
                content
            });
            expect(await db.collection('commits').findOne({ _id: published })).toMatchObject({
                releaseNumber: 2,
                content
            });
            expect(await db.collection('commits').findOne({ _id: head })).toMatchObject({
                contentRevision: 1,
                content: { slideSchema: 2 }
            });
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    },
    30000
);
