import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { importWorkspaceSettings } from '@repo/db/config';
import { projectLibraryCollections, workspaceCollections } from '@repo/db/project-library';
import { planUpgrade } from '@repo/db/upgrade';
import { MongoClient, ObjectId } from 'mongodb';

import type { WorkspaceDocuments } from '../collections';
import { commitFiles } from './git';
import { openWorkspace } from './settings';
import { repository } from './store';
import { upgradeRuntime } from './upgradeRuntime';
const uri = process.env.LIBRARY_TEST_MONGO ?? process.env.VIZZY_TEST_MONGO;
test.skipIf(!uri)(
    'legacy settings and the exact Git head move together or both stay intact',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('import_' + new ObjectId());
        const stored = workspaceCollections<WorkspaceDocuments>(db);
        // oxlint-disable-next-line repo/no-direct-db-collection -- Synthetic legacy records in this isolated test database.
        const config = db.collection('config');
        const value = { sdk: 1 as const, schedules: { update: 60 } };
        const legacy = { version: 1, ...value };
        async function seed(input: unknown, clean = false) {
            const repo = repository(stored, null, String(new ObjectId()));
            const base = await repo.save(await repo.head(), {
                dirty: true,
                files: [
                    await repo.entry('vizzy.json', JSON.stringify(input)),
                    await repo.entry('notes.md', 'other work')
                ]
            });
            if (clean) await commitFiles(repo, base, 'Initial version');
            return repo;
        }
        try {
            for (const extra of [
                { services: {} },
                { library: {} },
                { boundTasks: [] },
                { unknown: true },
                { version: 2 }
            ]) {
                const repo = await seed({ ...legacy, ...extra });
                const before = await repo.head();
                expect(await openWorkspace(repo, db)).toEqual(before);
                expect(await config.countDocuments({ projectId: repo.id })).toBe(0);
            }
            const conflict = await seed(legacy);
            const before = await conflict.head();
            const filter = {
                projectId: conflict.id,
                scope: 'workspace',
                key: 'workspace.' + conflict.id
            };
            await config.insertOne({
                ...filter,
                value: { sdk: 1, schedules: { other: 120 } },
                version: 1
            });
            expect(await openWorkspace(conflict, db)).toEqual(before);
            await config.updateOne(filter, { $set: { value } });
            expect(
                await importWorkspaceSettings(
                    conflict.id,
                    value,
                    async () => {
                        await config.updateOne(filter, { $inc: { version: 1 } });
                        return async () => {
                            throw Error('A concurrent edit must prevent cleanup');
                        };
                    },
                    db
                )
            ).toBeNull();
            expect(await conflict.head()).toEqual(before);
            expect((await openWorkspace(conflict, db)).files.map((f) => f.path)).toEqual([
                'notes.md'
            ]);
            const dirty = await seed(legacy);
            await assert.rejects(
                openWorkspace(
                    {
                        ...dirty,
                        stage: async () => {
                            throw Error('interrupted');
                        }
                    },
                    db
                ),
                /interrupted/
            );
            expect(await config.countDocuments({ projectId: dirty.id })).toBe(0);
            expect((await dirty.head()).files.length).toBe(2);
            for (const repo of [dirty, await seed(legacy, true)]) {
                const old = await repo.head();
                const result = await openWorkspace(repo, db);
                expect(result.files.map((f) => f.path)).toEqual(['notes.md']);
                expect(result.dirty).toBe(old.dirty);
                expect(result.commit === old.commit).toBe(old.dirty);
                expect(await config.findOne({ projectId: repo.id })).toMatchObject({
                    value,
                    version: 1
                });
                expect(await openWorkspace(repo, db)).toEqual(result);
            }
            expect((await planUpgrade(db)).configuration.warnings.join()).toContain('vizzy.json');
            await config.updateOne(filter, { $set: { 'value.sdk': 2 } });
            expect((await planUpgrade(db)).failures.join()).toContain('Invalid workspace settings');
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    },
    30000
);

test.skipIf(!uri)(
    'a release needs its verified bundle and reachable source even after restoration',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('restore_' + new ObjectId());
        try {
            const stored = workspaceCollections<WorkspaceDocuments>(db);
            const project = String(new ObjectId());
            const repo = repository(stored, null, project);
            const head = await repo.save(await repo.head(), {
                dirty: true,
                files: [await repo.entry('notes.md', 'test')]
            });
            await commitFiles(repo, head, 'Initial');
            const { commit, pack } = await repo.head();
            const runtime = upgradeRuntime({});
            const artifact = await repo.put(
                Buffer.from(JSON.stringify({ programs: [], commit, configVersion: 1 }))
            );
            const pin = { source: commit, pack, artifact, configVersion: 1 };
            const part = await repo.put(Buffer.from('a chunk'));
            const chunked = await repo.put(
                Buffer.from(
                    JSON.stringify({
                        programs: [],
                        commit,
                        configVersion: 1,
                        assetParts: { 'assets/test.txt': [part] }
                    })
                )
            );
            await runtime.verifyWorkspace(db, project, [commit], [{ ...pin, artifact: chunked }]);
            await stored.objects.deleteOne({ _id: 'workspaces/' + project + '/objects/' + part });
            await assert.rejects(
                runtime.verifyWorkspace(db, project, [commit], [{ ...pin, artifact: chunked }]),
                /unavailable/
            );
            await runtime.verifyWorkspace(db, project, [commit], [pin]);
            await assert.rejects(
                runtime.verifyWorkspace(db, project, ['a'.repeat(40)], [pin]),
                /Unreachable/
            );
            await assert.rejects(
                runtime.verifyWorkspace(db, project, [commit], [{ ...pin, configVersion: 2 }]),
                /mismatch/
            );
            await stored.objects.deleteOne({
                _id: 'workspaces/' + project + '/objects/' + artifact
            });
            await assert.rejects(
                runtime.verifyWorkspace(db, project, [commit], [pin]),
                /unavailable/
            );
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    },
    30000
);

test.skipIf(!uri)(
    'unpublished workspace verification checks main, named branches and uncommitted files',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('unpublished_' + new ObjectId());
        const stored = workspaceCollections<WorkspaceDocuments>(db);
        const id = String(new ObjectId());
        const repo = repository(stored, null, id);
        const runtime = upgradeRuntime({
            SERVER_DATABASE_URL: uri,
            SERVER_AUTH_SECRET: 'test',
            SERVER_CONFIG_ENCRYPTION_KEY: 'test'
        });
        const inspect = async () => (await planUpgrade(db, undefined, runtime)).failures;
        try {
            const draft = await repo.save(await repo.head(), {
                dirty: true,
                files: [await repo.entry('notes.md', 'main')]
            });
            await commitFiles(repo, draft, 'Main');
            const head = await repo.head();
            expect((await inspect()).join()).toContain('Unknown workspace project');
            const { projects } = projectLibraryCollections(db);
            await projects.insertOne({
                _id: new ObjectId(id),
                _version: 3,
                workspaceVersion: 1,
                defaultStageId: 'main',
                stages: [
                    {
                        id: 'main',
                        layout: { columns: 2, rows: 1, screenWidth: 1920, screenHeight: 1080 }
                    }
                ]
            });
            // oxlint-disable-next-line repo/no-direct-db-collection -- Simulate the account associated with a restored project.
            await db.collection('user').insertOne({ email: 'owner@example.test', role: 'admin' });
            // oxlint-disable-next-line repo/no-direct-db-collection -- Synthetic mail settings for this isolated fixture.
            await db.collection('config').insertMany(
                Object.entries({
                    'smtp.host': 'localhost',
                    'smtp.port': 1025,
                    'smtp.from': 'owner@example.test',
                    'smtp.user': 'test',
                    'smtp.pass': 'test'
                }).map(([key, value]) => ({ key, value, version: 1 }))
            );
            const wrong = await repo.entry('notes.md', 'different');
            await stored.heads.updateOne({ _id: id }, { $set: { files: [wrong] } });
            expect((await inspect()).join()).toContain('Missing or invalid workspace');
            await stored.heads.updateOne({ _id: id }, { $set: { files: head.files } });
            const created = await repo.createNamed('experiment', head);
            const branch = repository(stored, null, id, created._id.slice(25));
            const edit = await branch.save(await branch.head(), {
                dirty: true,
                files: [await branch.entry('notes.md', 'edited')]
            });
            await commitFiles(branch, edit, 'Branch');
            const saved = await branch.head();
            const dirty = await branch.entry('notes.md', 'unsaved');
            await branch.save(saved, { dirty: true, files: [dirty] });
            expect(await inspect()).toEqual([]);
            for (const hash of [head.pack, saved.pack, dirty.hash]) {
                const object = await stored.objects.findOneAndDelete({
                    _id: 'workspaces/' + id + '/objects/' + hash
                });
                assert(object);
                expect((await inspect()).join()).toContain('Missing or invalid workspace');
                await stored.objects.insertOne(object);
            }
            expect(await inspect()).toEqual([]);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    },
    30000
);
