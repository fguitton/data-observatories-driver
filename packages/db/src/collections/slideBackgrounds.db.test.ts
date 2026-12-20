import { expect, test } from 'bun:test';

import { MongoClient, ObjectId } from 'mongodb';

import { CommitsCollection } from './commits.collection';
import { moveStoredBackgrounds } from './slideBackgrounds';

const uri = process.env.VIZZY_TEST_MONGO ?? process.env.LIBRARY_TEST_MONGO;

const style = {
    numericId: 1,
    type: 'background',
    config: {
        cx: 0,
        cy: 0,
        width: 1,
        height: 1,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 0,
        visible: true
    },
    backgroundType: 'waves'
};
const shape = { numericId: 2, type: 'shape', config: { ...style.config, zIndex: 1 } };

test.skipIf(!uri)(
    'the stored move is a dry run until applied, and finds nothing the second time (decision 88)',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('slide_backgrounds_' + crypto.randomUUID().replaceAll('-', ''));
        try {
            const projectId = new ObjectId();
            const head = {
                _id: new ObjectId(),
                projectId,
                isMutableHead: true,
                content: { slides: [{ id: 'a', layers: [style, shape] }] },
                canvasCheckpoints: [{ slideId: 'a', fingerprint: 'f', update: 'u' }],
                canvasHistory: 'h',
                _version: 3
            };
            const version = {
                _id: new ObjectId(),
                projectId,
                content: {
                    slides: [
                        { id: 'a', program: { kind: 'slide', name: 'Globe' }, layers: [style] },
                        { id: 'b', layers: [shape] }
                    ]
                },
                _version: 3
            };
            const plain = {
                _id: new ObjectId(),
                projectId,
                content: { slides: [{ id: 'c', layers: [shape] }] }
            };
            await db.collection('commits').insertMany([head, version, plain]);

            const commits = new CommitsCollection(db);
            const projected = await commits.readCanvasHead(String(head._id));
            expect(projected?.checkpoints).toEqual([]);
            expect(projected?.history).toBeUndefined();
            expect(projected?.content.slides[0]?.program).toMatchObject({ style: 'waves' });
            const { insertedId } = await db
                .collection('commits')
                .insertOne({ ...head, _id: new ObjectId(), canvasIndex: 'stale' });
            await commits.updateSlides(insertedId, projected!.content.slides, 0);
            const saved = await commits.readCanvasHead(String(insertedId));
            expect(saved?.history).toBeUndefined();
            expect(saved?.indexUpdate).toBeUndefined();
            expect(saved?.checkpoints).toEqual([]);
            expect(saved?.content.slideSchema).toBe(2);
            const dry = await moveStoredBackgrounds(db, false);
            expect(dry.map((r) => [r.id, r.workingCopy, r.slides, r.action])).toEqual([
                [String(head._id), true, 1, 'moved'],
                [String(version._id), false, 1, 'kept']
            ]);
            expect(
                await db
                    .collection('commits')
                    .countDocuments({ 'content.slides.layers.type': 'background' })
            ).toBe(2);

            expect(await moveStoredBackgrounds(db, true)).toHaveLength(2);
            const read = (id: ObjectId) => db.collection('commits').findOne({ _id: id });
            const movedHead = (await read(head._id))!;
            expect(movedHead.content.slides[0].layers).toEqual([shape]);
            expect(movedHead.content.slides[0].program).toMatchObject({
                kind: 'builtin',
                style: 'waves'
            });
            expect(movedHead.canvasCheckpoints).toEqual([]);
            expect('canvasHistory' in movedHead).toBe(false);
            expect(movedHead._version).toBe(3);
            // A slide that ran a screen program keeps it.
            expect(await read(version._id)).toEqual(version);
            expect((await commits.findById(version._id))!.content.slides[0]).toMatchObject({
                id: 'a',
                program: { kind: 'slide', name: 'Globe' },
                layers: []
            });
            expect((await moveStoredBackgrounds(db, true)).map((r) => r.action)).toEqual(['kept']);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    },
    30_000
);

test.skipIf(!uri)(
    'the stored move never rewrites a published, pinned or wall-bound commit',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('slide_backgrounds_' + crypto.randomUUID().replaceAll('-', ''));
        try {
            const projectId = new ObjectId();
            const saved = (extra: object = {}) => ({
                _id: new ObjectId(),
                projectId,
                stageId: 'main',
                isMutableHead: false,
                content: { slides: [{ id: 'a', layers: [style, shape] }] },
                _version: 3,
                ...extra
            });
            const published = saved();
            const released = saved({ releaseNumber: 4, releaseArtifact: 'canvas' });
            const pinned = saved();
            const bound = saved();
            // The format's head is published too: its next edit would copy the old layers.
            const branch = 'b'.repeat(32);
            const head = saved({ workspaceBranch: branch });
            await db
                .collection('commits')
                .insertMany([published, released, pinned, bound, head].map((c) => ({ ...c })));
            await db.collection('projects').insertOne({
                _id: projectId,
                stages: [
                    { id: 'main', headCommitId: head._id, publishedCommitId: published._id },
                    { id: 'other', headCommitId: null, publishedCommitId: head._id }
                ]
            });
            await db
                .collection<{ _id: string }>('workspaceReleases')
                .insertOne({ _id: String(pinned._id) });
            await db.collection('walls').insertOne({ boundCommitId: String(bound._id) });

            const dry = await moveStoredBackgrounds(db, false);
            expect(dry.map((r) => [r.id, r.action])).toEqual([
                [String(published._id), 'kept'],
                [String(released._id), 'kept'],
                [String(pinned._id), 'kept'],
                [String(bound._id), 'kept'],
                [String(head._id), 'kept']
            ]);
            const applied = await moveStoredBackgrounds(db, true);
            expect(applied).toEqual(dry);
            for (const commit of [published, released, pinned, bound, head])
                expect(await db.collection('commits').findOne({ _id: commit._id })).toEqual(commit);
            expect(
                (await new CommitsCollection(db).findById(published._id))?.content.slides[0]
                    ?.program
            ).toMatchObject({ style: 'waves' });
            expect(await db.collection('commits').countDocuments()).toBe(5);
            expect(
                (await moveStoredBackgrounds(db, true)).filter((r) => r.action !== 'kept')
            ).toEqual([]);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    },
    30_000
);
