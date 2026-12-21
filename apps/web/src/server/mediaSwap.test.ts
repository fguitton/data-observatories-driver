import { test, expect } from 'bun:test';

import { createCollections } from '@repo/db/collections';
import { retentionCollections, workspaceCollections } from '@repo/db/project-library';
import { MongoClient, ObjectId } from 'mongodb';

import type { WorkspaceDocuments } from './collections';
import { reviewMedia, replaceInDrafts } from './mediaSwap';
import { restoreFromTrash } from './trash';

const uri = process.env.LIBRARY_TEST_MONGO;
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');
const actor = { email: 'admin@example.test', shared: true, edit: async () => true };
const services: Parameters<typeof replaceInDrafts>[5] = {
    serialize: (_id, task) => task(),
    flush: async () => true,
    announce: async () => {},
    relay: () => {},
    audit: async () => {}
};
const fixture = (projectId: ObjectId, name: string, shared = true) => ({
    _id: new ObjectId(),
    projectId,
    name,
    url: name,
    mimeType: 'image/png',
    size: 1024,
    createdAt: Date.now(),
    createdBy: actor.email,
    public: shared,
    _version: 1
});

test.skipIf(!uri)(
    'two projects change shared layers together, retaining releases through Trash and restore',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('swap_' + new ObjectId());
        const rows = retentionCollections(db);
        const repo = createCollections(db);
        try {
            const projects = [new ObjectId(), new ObjectId()];
            const old = fixture(projects[0], 'first.png');
            const next = fixture(projects[0], 'second.png');
            await rows.assets.insertMany([old, { ...next, mediaProcessing: true }]);
            const id = String(old._id);
            const target = String(next._id);
            const heads: string[] = [];
            const releases: string[] = [];
            const inactive: string[] = [];
            for (const _id of projects) {
                const slide = {
                    id: 'intro',
                    name: 'Welcome',
                    order: 0,
                    layers: [
                        {
                            type: 'image',
                            url: '/api/assets/' + old.url,
                            blurhash: '',
                            numericId: 1,
                            config: {
                                cx: 2,
                                cy: 3,
                                zIndex: 1,
                                width: 32,
                                height: 20,
                                visible: true,
                                rotation: 23
                            }
                        }
                    ]
                };
                const record = {
                    projectId: String(_id),
                    parentId: null,
                    stageId: 'wide',
                    authorEmail: actor.email,
                    message: 'version',
                    content: { slides: [slide] },
                    isAutoSave: false
                };
                const { id: release } = await repo.commits.insert({
                    ...record,
                    isMutableHead: false,
                    releaseNumber: 1
                });
                const { id: head } = await repo.commits.insert({
                    ...record,
                    isMutableHead: true,
                    parentId: release
                });
                inactive.push(
                    (
                        await repo.commits.insert({
                            ...record,
                            isMutableHead: true,
                            workspaceBranch: 'archived'
                        })
                    ).id
                );
                const branch = String(_id) + ':experiment';
                await workspaceCollections<WorkspaceDocuments>(db).heads.insertOne({
                    _id: branch,
                    gitHidden: false,
                    version: 1,
                    commit: '',
                    pack: '',
                    files: [],
                    dirty: false
                });
                heads.push(
                    (
                        await repo.commits.insert({
                            ...record,
                            isMutableHead: true,
                            workspaceBranch: 'experiment'
                        })
                    ).id
                );
                await rows.projects.insertOne({
                    _id,
                    name: 'Example ' + String(_id),
                    updatedAt: Date.now(),
                    stages: [
                        {
                            id: 'wide',
                            name: 'Wide',
                            headCommitId: new ObjectId(head),
                            publishedCommitId: new ObjectId(release)
                        }
                    ]
                });
                heads.push(head);
                releases.push(release);
            }
            const check = async (ids: string[], name: string) => {
                for (const head of ids) {
                    const layer = (await repo.commits.readCanvasHead(head))!.content.slides[0]
                        .layers[0];
                    expect(layer.url).toBe('/api/assets/' + name);
                    expect(layer.config).toMatchObject({ cx: 2, cy: 3, rotation: 23 });
                }
            };
            const review = await reviewMedia(db, id, actor);
            expect(review).toMatchObject({
                projects: 2,
                saved: 2,
                released: 2,
                archived: 2,
                storage: { available: { bytes: 2048, count: 2 } }
            });
            await expect(
                reviewMedia(db, id, { ...actor, edit: async (p) => p === String(projects[0]) })
            ).rejects.toThrow('permission');
            const apply = (token: string, custom = services) =>
                replaceInDrafts(db, id, target, token, actor, custom);
            await expect(apply(review.review)).rejects.toThrow('not ready');
            await rows.assets.updateOne(
                { _id: next._id },
                { $set: { mediaProcessing: false, mediaFailure: { code: 'unknown' } } }
            );
            await expect(apply(review.review)).rejects.toThrow('not ready');
            await check(heads, old.name);
            await rows.assets.updateOne({ _id: next._id }, { $unset: { mediaFailure: '' } });
            await rows.commits.updateOne(
                { _id: new ObjectId(heads[0]) },
                { $inc: { contentRevision: 1 } }
            );
            await expect(apply(review.review)).rejects.toThrow('changed');
            const updated = await reviewMedia(db, id, actor);
            await expect(
                apply(updated.review, {
                    ...services,
                    audit: async () => {
                        throw Error('audit unavailable');
                    }
                })
            ).rejects.toThrow('audit unavailable');
            await check(heads, old.name);
            const sent: string[] = [];
            await apply(updated.review, {
                ...services,
                relay: (delta) => sent.push(delta.commitId)
            });
            expect(sent.sort()).toEqual([...heads].sort());
            await check(heads, next.name);
            await check(releases, old.name);
            await check(inactive, old.name);
            await repo.assets.softDelete(id, actor.email);
            expect((await reviewMedia(db, target, actor)).storage.trash).toMatchObject({
                count: 1,
                bytes: 1024
            });
            await check(releases, old.name);
            await restoreFromTrash(db, id, { email: actor.email, role: 'operator' });
            expect((await reviewMedia(db, id, actor)).usage).toHaveLength(0);
            await check(heads, next.name);
            await check(releases, old.name);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    },
    20000
);

test.skipIf(!uri)(
    'linked project files require indexed replacements and leave inactive settings alone',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('swap_' + new ObjectId());
        const rows = retentionCollections(db);
        try {
            const project = new ObjectId();
            await rows.projects.insertOne({
                _id: project,
                name: 'Private',
                stages: [],
                updatedAt: Date.now()
            });
            const old = fixture(project, 'source.png', false);
            const next = fixture(project, 'target.png', false);
            await rows.assets.insertMany([old, next]);
            const id = String(old._id);
            const target = String(next._id);
            for (const suffix of ['', ':inactive'])
                await rows.settings.insertOne({
                    projectId: String(project) + suffix,
                    scope: 'workspace',
                    version: 2,
                    value: { sdk: 1, library: { 'library/picture': id } }
                });
            const impact = await reviewMedia(db, id, actor);
            expect(impact.links).toHaveLength(1);
            const apply = () => replaceInDrafts(db, id, target, impact.review, actor, services);
            await expect(apply()).rejects.toThrow('not ready');
            await rows.assets.updateOne(
                { _id: next._id },
                { $set: { mediaIndex: { version: 'ready', index: 'index' } } }
            );
            await apply();
            expect(
                (await rows.settings.findOne({ projectId: String(project) }))?.value.library[
                    'library/picture'
                ]
            ).toBe(target);
            expect(
                (await rows.settings.findOne({ projectId: String(project) + ':inactive' }))?.value
                    .library['library/picture']
            ).toBe(id);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    },
    20000
);
