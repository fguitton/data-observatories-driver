import { expect, test } from 'bun:test';

import { CommitsCollection, VersionsCollection } from '@repo/db/collections';
import { workspaceCollections } from '@repo/db/project-library';
import { MongoClient, ObjectId } from 'mongodb';

import type { WorkspaceDocuments } from '../collections';
import { compareVersions } from './compareVersions';
import { commitFiles, history } from './git';
import type { MergeDeps } from './mergeIntoMain';
import { ensureBuilt, NoChanges, saveVersion, unbuilt } from './saveVersion';
import { SourceDecisionRequired } from './saveVersion';
import { CodeUnavailable, repository, WorkspaceError } from './store';

const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');

type Slides = Parameters<CommitsCollection['updateSlides']>[1];
const slide = (id: string, name: string, layers: Slides[number]['layers'] = []) => ({
    id,
    order: 0,
    name,
    layers
});

async function withDb(work: (db: ReturnType<MongoClient['db']>) => Promise<void>) {
    const client = new MongoClient(uri!);
    const db = client.db('save_version_' + new ObjectId());
    try {
        await work(db);
    } finally {
        await db.dropDatabase();
        await client.close();
    }
}

/** A project with two formats on main, each with a saved first version, and code. */
async function setUp(db: ReturnType<MongoClient['db']>, withCode = true) {
    const commits = new CommitsCollection(db);
    const versions = new VersionsCollection(db);
    const stored = workspaceCollections<WorkspaceDocuments>(db);
    const project = String(new ObjectId());
    const repo = repository(stored, null, project);
    const build = { fails: null as WorkspaceError | null, runs: 0, built: [] as string[] };
    // A fault to inject: the version write fails after the commit and snapshots were written.
    const fault = { versionWrite: false };
    const deps: MergeDeps = {
        workspace: stored,
        storage: null,
        commits,
        versions: {
            ensureIndexes: () => versions.ensureIndexes(),
            mergeSettings: (...args) => versions.mergeSettings(...args),
            configuration: (p, b, s) => versions.configuration(p, b, s),
            newId: () => versions.newId(),
            setBuild: (id, result) => versions.setBuild(id, result),
            findByIds: (ids) => versions.findByIds(ids),
            latest: (project, branch) => versions.latest(project, branch),
            stage: (session, id, data) => {
                if (fault.versionWrite) throw Error('The server stopped.');
                return versions.stage(session, id, data);
            }
        },
        flush: async () => true,
        serialize: (_id, task) => task(),
        relay: () => {},
        build: async (_repo, code) => {
            build.runs++;
            build.built.push(code.commit);
            if (build.fails) throw build.fails;
            return [{ kind: 'slide', name: 'Globe' }];
        },
        announce: async () => {}
    };
    const versionId = versions.newId();
    const snapshots: { stageId: string; commitId: string }[] = [];
    const heads: Record<string, string> = {};
    for (const stage of ['wide', 'tall']) {
        const head = await commits.insert({
            projectId: project,
            stageId: stage,
            parentId: null,
            authorEmail: 'editor@example.test',
            message: 'HEAD',
            content: { slides: [slide('intro', 'Intro')] },
            isAutoSave: false,
            isMutableHead: true
        });
        const row = (await commits.findById(head.id))!;
        const commitId = await commits.saveHeadSnapshot(head.id, row.contentRevision ?? 0, {
            projectId: project,
            stageId: stage,
            parentId: null,
            authorEmail: 'editor@example.test',
            message: 'Start',
            content: row.content,
            isAutoSave: false,
            isMutableHead: false,
            // Saved as a version, as Save version leaves it.
            versionId
        });
        snapshots.push({ stageId: stage, commitId });
        heads[stage] = head.id;
    }
    if (withCode)
        await commitFiles(
            repo,
            { ...(await repo.head()), files: [await repo.entry('src/a.ts', 'one\n')], dirty: true },
            'Start'
        );
    await db.client.withSession(async (session) =>
        versions.stage(session, versionId, {
            projectId: project,
            branch: '',
            kind: 'save',
            git: true,
            message: 'Start',
            authorEmail: 'editor@example.test',
            snapshots,
            sourceCommit: (await repo.head()).commit || null,
            build: { status: 'passed' }
        })
    );
    const info = {
        id: project,
        stages: [
            { id: 'wide', name: 'Wide', headCommitId: heads.wide },
            { id: 'tall', name: 'Tall', headCommitId: heads.tall }
        ]
    };
    // oxlint-disable-next-line repo/no-direct-db-collection -- seed only the persisted stage pointers in this disposable database
    await db.collection('projects').insertOne({
        _id: new ObjectId(project),
        _version: 3,
        workspaceVersion: 1,
        stages: info.stages.map((s) => ({ ...s, headCommitId: new ObjectId(s.headCommitId) }))
    });
    async function edit(stage: string, slides: Slides) {
        const row = (await commits.findById(heads[stage]))!;
        await commits.updateSlides(heads[stage], slides, row.contentRevision ?? 0);
    }
    async function editCode(text: string) {
        const head = await repo.head();
        await repo.save(head, { files: [await repo.entry('src/a.ts', text)], dirty: true });
    }
    const save = (message: string) =>
        saveVersion(deps, { project: info, branch: '', actor: 'amira@example.test', message });
    return {
        commits,
        versions,
        versionId,
        repo,
        deps,
        info,
        heads,
        build,
        fault,
        edit,
        editCode,
        save
    };
}

test.skipIf(!uri)(
    'Save version saves the slides of every format and the code as one version (VER-01, VER-07)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const before = await t.repo.head();
            await t.edit('wide', [slide('intro', 'New title')]);
            await t.editCode('two\n');

            const saved = (await t.save('New title and code'))!;

            // The code became the next Git commit on main, with the note as its message.
            const code = await t.repo.head();
            expect(code.dirty).toBe(false);
            expect(code.commit).not.toBe(before.commit);
            expect((await history(t.repo, code))[0]).toBe(code.commit + ' New title and code');
            // Each format's slides are a snapshot naming the version, and the version names both.
            const version = (await t.versions.findById(saved.id))!;
            expect(version).toMatchObject({
                projectId: t.info.id,
                branch: '',
                kind: 'save',
                git: true,
                message: 'New title and code',
                authorEmail: 'amira@example.test',
                sourceCommit: code.commit,
                build: { status: 'passed' }
            });
            expect(version.snapshots.map((s) => s.stageId)).toEqual(['wide', 'tall']);
            for (const { stageId, commitId } of version.snapshots) {
                const snapshot = (await t.commits.findById(commitId))!;
                expect(snapshot).toMatchObject({
                    stageId,
                    versionId: saved.id,
                    isMutableHead: false,
                    message: 'New title and code'
                });
                expect((await t.commits.findById(t.heads[stageId]))!.parentId).toBe(commitId);
            }
            const wide = (await t.commits.findById(version.snapshots[0].commitId))!;
            expect(wide.content.slides[0].name).toBe('New title');
        })
);

test.skipIf(!uri)(
    'slides alone are a version on the commit main is on, so the Git ref does not move (decision 2)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const before = await t.repo.head();
            await t.edit('tall', [slide('intro', 'Taller title')]);

            const saved = (await t.save(''))!;

            expect(await t.repo.head()).toEqual(before);
            expect(saved).toMatchObject({ git: false, sourceCommit: before.commit, code: null });
            expect(await t.versions.findById(saved.id)).toMatchObject({
                git: false,
                message: 'Saved in Studio',
                sourceCommit: before.commit
            });
        })
);

test.skipIf(!uri)(
    'with nothing new since the last version, nothing is saved and the refusal names it',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            expect(await t.save('Nothing')).toBeNull();
            expect(await t.versions.count()).toBe(1);
            const again = () =>
                saveVersion(t.deps, {
                    project: t.info,
                    branch: '',
                    actor: 'other@example.test',
                    message: 'Again',
                    reportUnchanged: true
                }).catch((e: unknown) => {
                    if (e instanceof NoChanges) return e;
                    throw e;
                });
            expect(await again()).toMatchObject({
                message: 'No changes since version 1.',
                author: 'editor@example.test'
            });
            await t.editCode('two\n');
            await t.save('Code only');
            expect(await again()).toMatchObject({
                message: 'No changes since version 2.',
                author: 'amira@example.test'
            });
            expect(await t.save('Again')).toBeNull();
        })
);

test.skipIf(!uri)(
    'code pushed since the last version is saved with the current slides, though a push is no version',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            await t.edit('wide', [slide('intro', 'Wider')]);
            const first = (await t.save('First'))!;
            expect(await t.save('Nothing')).toBeNull();
            // A push moves the branch's code without making a version (VER-31).
            await commitFiles(
                t.repo,
                {
                    ...(await t.repo.head()),
                    files: [await t.repo.entry('src/a.ts', 'pushed\n')],
                    dirty: true
                },
                'Pushed'
            );
            const pushed = await t.repo.head();
            expect(pushed.commit).not.toBe(first.sourceCommit);
            expect(await t.versions.count()).toBe(2);

            const saved = (await t.save('After the push'))!;

            expect(saved).toMatchObject({ git: false, sourceCommit: pushed.commit, code: null });
            expect(await t.versions.findById(saved.id)).toMatchObject({
                sourceCommit: pushed.commit
            });
            expect(await t.save('Again')).toBeNull();
        })
);

test.skipIf(!uri)(
    'a version whose code does not build is saved with its build failed (VER-12)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            await t.editCode('broken(\n');
            t.build.fails = new WorkspaceError(
                'src/a.ts:1:7: Expected ")" but found end of file',
                422
            );

            const saved = (await t.save('Broken'))!;

            const failed = {
                status: 'failed' as const,
                error: 'src/a.ts:1:7: Expected ")" but found end of file'
            };
            expect(saved.build).toEqual(failed);
            expect((await t.versions.findById(saved.id))!.build).toEqual(failed);
            // A slide naming a program the code lacks fails the build too.
            t.build.fails = null;
            await t.edit('wide', [
                { ...slide('intro', 'Intro'), program: { kind: 'slide', name: 'Missing' } }
            ]);
            expect((await t.save('Program'))!.build).toEqual({
                status: 'failed',
                error: 'Intro needs slide/Missing'
            });
            // Git being busy is not a failed build: the version stays pending.
            t.build.fails = new WorkspaceError('Git is busy', 503);
            await t.edit('wide', [slide('intro', 'Later')]);
            const busy = (await t.save('Busy'))!;
            expect((await t.versions.findById(busy.id))!.build).toEqual({ status: 'pending' });
        })
);

test.skipIf(!uri)(
    'the commit, the snapshots and the version land together or not at all (VER-01)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            await t.edit('wide', [slide('intro', 'New title')]);
            await t.editCode('two\n');
            const code = await t.repo.head();
            const wide = (await t.commits.findById(t.heads.wide))!;
            const snapshots = await t.commits.count({ isMutableHead: false });
            t.fault.versionWrite = true;

            expect(await t.save('Lost').catch((e: Error) => e.message)).toBe('The server stopped.');

            expect(await t.repo.head()).toEqual(code);
            expect((await t.commits.findById(t.heads.wide))!).toMatchObject({
                parentId: wide.parentId,
                contentRevision: wide.contentRevision
            });
            expect(await t.commits.count({ isMutableHead: false })).toBe(snapshots);
            expect(await t.versions.count()).toBe(1);
            expect(t.build.runs).toBe(0);
        })
);

test.skipIf(!uri)(
    'Publish builds a version still waiting to build, at the code it was saved with (VER-12)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            // Saved while code couldn't run here: both versions wait to build.
            t.build.fails = new WorkspaceError('Server code can’t run on this Vizzy server.', 503);
            await t.editCode('two\n');
            const first = (await t.save('First'))!;
            await t.editCode('three\n');
            const second = (await t.save('Second'))!;
            expect(first.build).toEqual({ status: 'pending' });
            const slides = [{ slides: [slide('intro', 'Intro')] }];
            const stored = async (id: string) => (await t.versions.findById(id))!;

            // Still unable to run code: it stays pending, and nothing is recorded.
            expect(await ensureBuilt(t.deps, t.repo, await stored(first.id), slides)).toEqual({
                status: 'pending'
            });
            expect((await stored(first.id)).build).toEqual({ status: 'pending' });

            // Once code runs, the first version builds at its own commit, not the branch's latest.
            t.build.fails = null;
            t.build.built = [];
            expect(await ensureBuilt(t.deps, t.repo, await stored(first.id), slides)).toEqual({
                status: 'passed'
            });
            expect(t.build.built).toEqual([first.sourceCommit!]);
            expect(first.sourceCommit).not.toBe(second.sourceCommit);
            expect((await stored(first.id)).build).toEqual({ status: 'passed' });
            // A built version is not built again.
            await ensureBuilt(t.deps, t.repo, await stored(first.id), slides);
            expect(t.build.built).toHaveLength(1);

            // A failure is recorded with its reason.
            t.build.fails = new WorkspaceError('src/a.ts:1:1: Unexpected "three"', 422);
            const failed = { status: 'failed' as const, error: 'src/a.ts:1:1: Unexpected "three"' };
            expect(await ensureBuilt(t.deps, t.repo, await stored(second.id), slides)).toEqual(
                failed
            );
            expect((await stored(second.id)).build).toEqual(failed);
        })
);

test.skipIf(!uri)(
    'slides saved before version records are saved as a version without any change, so they can be published',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            // Each format's last saved snapshot predates version records.
            // oxlint-disable-next-line repo/no-direct-db-collection -- the stored shape before versions existed.
            await db
                .collection('commits')
                .updateMany({ isMutableHead: false }, { $unset: { versionId: '' } });
            const code = await t.repo.head();

            const err = await t.save('Save historical').catch((e: unknown) => e);
            if (!(err instanceof SourceDecisionRequired))
                throw Error('Source decision was skipped');
            expect(err.decision.commit).toBe(code.commit);
            const saved = (await saveVersion(t.deps, {
                project: t.info,
                branch: '',
                actor: 'editor@example.test',
                message: 'Saved in Studio',
                sourceDecision: err.decision.token
            }))!;

            expect(saved).not.toBeNull();
            expect(saved.git).toBe(false);
            expect(saved.sourceCommit).toBe(code.commit);
            expect(saved.snapshots.map((s) => s.stageId).sort()).toEqual(['tall', 'wide']);
            for (const s of saved.snapshots)
                expect((await t.commits.findById(s.commitId))!.content.slides).toEqual([
                    slide('intro', 'Intro')
                ]);
            // Now on a version: saving again finds nothing new.
            expect(await t.save('Again')).toBeNull();
        })
);

test('Publish says plainly why a version with code can’t be built now', () => {
    expect(unbuilt('Version 2', new CodeUnavailable())).toBe(
        'This Vizzy server can’t run code, so it can’t build Version 2. A version with code is published only after its code builds. Nothing was published.'
    );
    // Code runs here, but not at the moment: it says why, and to try again.
    expect(unbuilt('Version 2', new WorkspaceError('Git is busy', 503))).toBe(
        'Couldn’t build Version 2 right now: Git is busy. Nothing was published. Try again.'
    );
});

test.skipIf(!uri)(
    'a clean Git head and all working copies must still agree when the save queue drains',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            let raced = false;
            t.deps.serialize = async (_id, task) => {
                if (!raced) {
                    raced = true;
                    await commitFiles(
                        t.repo,
                        {
                            ...(await t.repo.head()),
                            files: [await t.repo.entry('src/a.ts', 'advanced')],
                            dirty: true
                        },
                        'External advance'
                    );
                    await t.edit('wide', [slide('intro', 'After push')]);
                }
                return task();
            };
            expect(await t.save('Stale save').catch((e) => e)).toBeInstanceOf(WorkspaceError);
            expect(await t.versions.count()).toBe(1);
            const saved = await t.save('Retry');
            expect(saved?.sourceCommit).toBe((await t.repo.head()).commit);
            // oxlint-disable-next-line repo/no-direct-db-collection -- seed only the persisted stage pointers in this disposable database
            await db
                .collection('projects')
                .updateOne(
                    { _id: new ObjectId(t.info.id) },
                    { $set: { 'stages.0.headCommitId': new ObjectId() } }
                );
            expect(await t.save('Wrong pointer').catch((e) => e)).toBeInstanceOf(WorkspaceError);
            expect(await t.versions.count()).toBe(2);
        })
);

test.skipIf(!uri)('a missing paired record is not a successful unchanged save', async () =>
    withDb(async (db) => {
        const t = await setUp(db);
        await t.versions.delete(t.versionId);
        await expect(t.save('Save')).rejects.toThrow('broken version link');
    })
);

test.skipIf(!uri)(
    'Save creates one working copy for an unopened legacy format even when two editors open it',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const tall = t.info.stages[1]!;
            const legacy = (await t.commits.findById(tall.headCommitId))!.parentId!;
            const original = await t.commits.findById(legacy);
            await t.commits.delete(tall.headCommitId);
            tall.headCommitId = legacy;
            // oxlint-disable-next-line repo/no-direct-db-collection -- recreate a main stage pointing at its immutable publication
            const projects = db.collection('projects');
            await projects.updateOne(
                {},
                {
                    $set: {
                        'stages.1.headCommitId': new ObjectId(legacy),
                        'stages.1.publishedCommitId': new ObjectId(legacy)
                    }
                }
            );
            await t.edit('wide', [slide('intro', 'Edited')]);
            const open = () =>
                t.commits.ensureMainHead(t.info.id, 'tall', legacy, 'test@example.test');
            const [version, a, b] = await Promise.all([t.save('Two formats'), open(), open()]);
            expect(a.id).toBe(b.id);
            expect(tall.headCommitId).toBe(a.id);
            expect(await t.commits.count({ stageId: 'tall', isMutableHead: true })).toBe(1);
            expect((await projects.findOne({}))!.stages[1].publishedCommitId).toEqual(
                new ObjectId(legacy)
            );
            expect(await t.commits.findById(legacy)).toEqual(original);
            const snapshot = version!.snapshots.find((s) => s.stageId === 'tall')!;
            expect(await t.commits.findById(snapshot.commitId)).toMatchObject({
                parentId: legacy,
                content: original!.content
            });
            expect(await t.commits.findById(a.id)).toMatchObject({ parentId: snapshot.commitId });
        })
);
test.skipIf(!uri)(
    'slide-only validation is atomic, restartable and returns the persisted winner',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db, false);
            const slides = [
                { ...slide('intro', 'Intro'), program: { kind: 'slide' as const, name: 'Missing' } }
            ];
            await t.edit('wide', slides);
            const saved = (await t.save('No code'))!;
            expect(saved.sourceCommit).toBeNull();
            expect(saved.build.status).toBe('failed');
            expect((await t.versions.findById(saved.id))!.build).toEqual(saved.build);
            // oxlint-disable-next-line repo/no-direct-db-collection -- simulate a crash in the previous two-step implementation
            await db
                .collection('versions')
                .updateOne(
                    { _id: new ObjectId(saved.id) },
                    { $set: { build: { status: 'pending' } } }
                );
            const pending = (await t.versions.findById(saved.id))!;
            const recover = () => ensureBuilt(t.deps, t.repo, pending, [{ slides }]);
            expect(await Promise.all([recover(), recover()])).toEqual([saved.build, saved.build]);
            expect(await t.versions.setBuild(saved.id, { status: 'passed' })).toEqual(saved.build);
            expect(t.build.runs).toBe(0);
            await t.edit('wide', [slide('intro', 'Fixed')]);
            expect((await t.save('Fixed'))!.build.status).toBe('passed');
        })
);

test.skipIf(!uri)('Save refuses an editor head outside the selected branch', async () =>
    withDb(async (db) => {
        const t = await setUp(db);
        await t.edit('wide', [slide('intro', 'Never save this')]);
        await expect(
            saveVersion(t.deps, {
                project: t.info,
                branch: '',
                expectedHead: String(new ObjectId()),
                actor: 'alice',
                message: 'Wrong editor'
            })
        ).rejects.toThrow('selected branch');
        expect(await t.versions.count()).toBe(1);
    })
);

test.skipIf(!uri)(
    'changing settings alone creates one numbered project version on the existing source',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const first = await t.versions.findById(t.versionId);
            expect(first).toMatchObject({
                number: 1,
                parents: [],
                configuration: { version: 0, value: { sdk: 1, schedules: {} } }
            });
            const projectId = t.info.id;
            // oxlint-disable-next-line repo/no-direct-db-collection -- seed the isolated workspace settings
            const config = db.collection('config');
            await config.insertOne({
                scope: 'workspace',
                projectId,
                key: 'workspace.' + projectId,
                version: 1,
                value: { sdk: 1, schedules: { Report: 120 } }
            });
            expect((await t.versions.latestSources(projectId)).changed.has('')).toBe(true);
            const saved = (await t.save('Report schedule'))!;
            expect((await t.versions.latestSources(projectId)).changed.has('')).toBe(false);
            expect(saved.git).toBeFalse();
            expect(await t.versions.findById(saved.id)).toMatchObject({
                number: 2,
                parents: [first!.id],
                sourceCommit: first!.sourceCommit,
                configuration: { version: 1, value: { sdk: 1, schedules: { Report: 120 } } }
            });
            expect(saved.snapshots).toHaveLength(2);
            expect(await t.save('Same settings')).toBeNull();
            await config.updateOne(
                { projectId },
                { $set: { version: 2, 'value.schedules.Report': 300 } }
            );
            expect(
                (await t.versions.findById(saved.id))!.configuration?.value.schedules.Report
            ).toBe(120);
            expect(
                (await t.versions.findById(t.versionId))!.configuration?.value.schedules
            ).toEqual({});
        })
);

test.skipIf(!uri)(
    'a failed save rolls back its number and a missing sequence cannot reuse history',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            await t.edit('wide', [slide('intro', 'Keep my draft')]);
            await saveVersion(t.deps, {
                project: t.info,
                branch: '',
                actor: 'author@example.test',
                message: 'Broken audit',
                record: async () => {
                    throw Error('Audit blocked');
                }
            }).then(
                () => {
                    throw Error('Unexpected save');
                },
                (e: Error) => expect(e.message).toBe('Audit blocked')
            );
            const saved = await t.save('Recovered');
            expect((await t.versions.findById(saved!.id))!.number).toBe(2);
            // oxlint-disable-next-line repo/no-direct-db-collection -- partial restore fixture
            await db.collection('versionSequences').deleteMany({});
            await t.edit('wide', [slide('intro', 'Preserve this too')]);
            const failure = await t.save('Do not reuse').catch((e: unknown) => e);
            expect(failure).toMatchObject({
                message: expect.stringContaining('stale project version sequence')
            });
            expect(await t.versions.count()).toBe(2);
            expect((await t.commits.findById(t.heads.wide))!.content.slides[0]!.name).toBe(
                'Preserve this too'
            );
        })
);

test.skipIf(!uri)(
    'a new unopened format belongs to the next save, never to earlier versions (VER-01)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const initial = await t.versions.findById(t.versionId);
            const extra = { id: 'new', name: 'New', headCommitId: null };
            // oxlint-disable-next-line repo/no-direct-db-collection -- simulate a concurrent format addition in this isolated project
            await db
                .collection('projects')
                .updateOne({ _id: new ObjectId(t.info.id) }, { $set: { 'stages.2': extra } });
            await expect(t.save('stale')).rejects.toThrow('working copies changed');
            const project = { ...t.info, stages: [...t.info.stages, extra] };
            const result = await saveVersion(t.deps, {
                project,
                branch: '',
                actor: 'editor@example.test',
                message: 'All three'
            });
            expect(result?.snapshots.map((s) => s.stageId)).toEqual(['wide', 'tall', 'new']);
            const added = await t.commits.findById(
                result!.snapshots.find((s) => s.stageId === 'new')!.commitId
            );
            expect(added?.content.slides).toMatchObject([{ name: 'Slide 1', layers: [] }]);
            expect(await t.versions.findById(t.versionId)).toEqual(initial);
            expect(
                await saveVersion(t.deps, {
                    project,
                    branch: '',
                    actor: 'editor@example.test',
                    message: 'Retry'
                })
            ).toBeNull();
        })
);

test.skipIf(!uri)(
    'a historical no-code choice expires when a collaborator edits the source',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db, false);
            // oxlint-disable-next-line repo/no-direct-db-collection -- reproduce historical snapshots without source records.
            await db
                .collection('commits')
                .updateMany({ isMutableHead: false }, { $unset: { versionId: '' } });
            const err = await t.save('Without code').catch((e: unknown) => e);
            if (!(err instanceof SourceDecisionRequired))
                throw Error('Source decision was skipped');
            expect(err.decision.commit).toBeNull();
            await t.editCode('export const slide=1');
            await expect(
                saveVersion(t.deps, {
                    project: t.info,
                    branch: '',
                    actor: 'editor@example.test',
                    message: 'Stale decision',
                    sourceDecision: err.decision.token
                })
            ).rejects.toThrow('Source not recorded');
            expect((await t.repo.head()).dirty).toBe(true);
        })
);

test.skipIf(!uri)(
    'Git first push finds the saved source with its schema and all matching slide versions',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const history = [(await t.repo.head()).commit];
            expect(await t.versions.matchingSources(t.info.id, history)).toEqual([
                { id: t.versionId, number: 1, sourceCommit: history[0] }
            ]);
            await t.edit('wide', [slide('intro', 'Other title')]);
            await t.save('Second version');
            expect(
                (await t.versions.matchingSources(t.info.id, history)).map((v) => v.number)
            ).toEqual([2, 1]);
        })
);

test.skipIf(!uri)(
    'compare saved versions across formats and load the exact file on demand without changing a draft',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            await t.edit('wide', [slide('intro', 'New title'), slide('second', 'New slide')]);
            await t.editCode('two\n');
            await t.save('Next');
            await t.editCode('still editing\n');
            const head = await t.repo.head();
            const page = await t.versions.page(t.info.id);
            expect(page.items.map((i) => i.number)).toEqual([2, 1]);
            expect((await t.versions.page(t.info.id, 2, '')).items.map((i) => i.number)).toEqual([
                1
            ]);
            expect(page.items[0]).not.toHaveProperty('configuration');
            const first = await t.versions.page(t.info.id, undefined, '', 1);
            expect(first.before).toBe(2);
            expect(first.items[0]?.ancestry).toEqual([{ number: 1, branch: '' }]);
            expect(first.items[0]?.sourceChanged).toBe(true);
            expect((await t.versions.page(t.info.id, first.before!, '', 1)).items[0]?.number).toBe(
                1
            );
            const { versionPreview } = await import('./versionPreview');
            const layout = { rows: 1, columns: 2, screenWidth: 1920, screenHeight: 1080 };
            const figures = await versionPreview(t, t.repo, 2, 'wide', layout, 0, true);
            expect(figures.changes).toEqual({ added: 1, edited: 1, removed: 0 });
            expect(figures.source).toBe('1 file · +1 / −1');
            expect(figures.previews[0]?.image).toStartWith('data:image/webp;base64,');
            expect((await versionPreview(t, t.repo, 2, 'wide', layout, 0, false)).previews).toEqual(
                figures.previews
            );
            await expect(versionPreview(t, t.repo, 2, 'missing', layout, 0, false)).rejects.toThrow(
                'no snapshot'
            );
            const diff = await compareVersions(t, t.repo, 1, 2);
            expect(diff).toMatchObject({
                files: [{ path: 'src/a.ts', added: 1, removed: 1 }],
                settings: [],
                conflicts: 0,
                uncertain: false
            });
            if (!('changes' in diff)) throw Error('Missing slide changes');
            expect(diff.changes).toEqual([
                { format: 'wide', items: ['Intro · name', 'Added New slide'] }
            ]);
            expect(await compareVersions(t, t.repo, 1, 2, 'src/a.ts')).toEqual({
                before: 'one\n',
                after: 'two\n'
            });
            await expect(compareVersions(t, t.repo, 1, 2, '../outside')).rejects.toThrow();
            await expect(compareVersions(t, t.repo, 1, 3)).rejects.toThrow(
                'Choose two saved versions'
            );
            expect(await t.repo.head()).toEqual(head);
        })
);

test.skipIf(!uri)('compare the first code commit to a slides-only version', async () =>
    withDb(async (db) => {
        const t = await setUp(db, false);
        await t.editCode('first\n');
        await t.save('Introduce code');
        expect(await compareVersions(t, t.repo, 1, 2)).toMatchObject({
            files: [{ path: 'src/a.ts', added: 1, removed: 0 }]
        });
        expect(await compareVersions(t, t.repo, 1, 2, 'src/a.ts')).toEqual({
            before: '',
            after: 'first\n'
        });
    })
);

test.skipIf(!uri)(
    'independent gateways saving the same shared draft allocate one version and leave later edits in the draft',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const second = await MongoClient.connect(uri!);
            try {
                const other = second.db(db.databaseName);
                const remote: MergeDeps = {
                    ...t.deps,
                    workspace: workspaceCollections<WorkspaceDocuments>(other),
                    commits: new CommitsCollection(other),
                    versions: new VersionsCollection(other)
                };
                await t.edit('wide', [slide('intro', 'Together')]);
                const input = {
                    project: t.info,
                    branch: '',
                    message: 'Capture',
                    reportUnchanged: true
                };
                const compete = async (deps: MergeDeps, actor: string) => {
                    try {
                        return await saveVersion(deps, { ...input, actor });
                    } catch (error) {
                        if (!(error instanceof WorkspaceError) || error.status !== 409) throw error;
                        expect(error.message).toMatch(
                            /working copies changed|No changes since version 2/
                        );
                        return null;
                    }
                };
                const results = await Promise.all([
                    compete(t.deps, 'one@example.test'),
                    compete(remote, 'two@example.test')
                ]);
                const saved = results.filter((result) => result !== null);
                expect(saved).toHaveLength(1);
                expect(await t.versions.count()).toBe(2);
                const wide = saved[0]!.snapshots.find((row) => row.stageId === 'wide')!;
                await t.edit('wide', [slide('intro', 'Later')]);
                expect(
                    (await new CommitsCollection(other).findById(wide.commitId))?.content.slides[0]
                        .name
                ).toBe('Together');
                expect(
                    (await new CommitsCollection(other).findById(t.heads.wide))?.content.slides[0]
                        .name
                ).toBe('Later');
                expect((await t.save('After'))?.snapshots).toHaveLength(2);
                expect(await t.versions.count()).toBe(3);
            } finally {
                await second.close();
            }
        }),
    30000
);

test.skipIf(!uri)(
    'format history lists metadata and evaluates working copies without returning slide content',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const history = () => t.commits.historySummaries(t.info.id, 'wide');
            const first = await history();
            expect(first.find((v) => v.isMutableHead)?.draftChanged).toBe(false);
            await t.edit('wide', [slide('only', 'Draft')]);
            const working = await history();
            expect(working.find((v) => v.isMutableHead)).toMatchObject({
                firstSlideId: 'only',
                draftChanged: true
            });
            const saved = await t.save('Summary test');
            const after = await history();
            expect(after.find((v) => v.isMutableHead)?.draftChanged).toBe(false);
            expect(after.find((v) => v.versionId === saved?.id)).toMatchObject({
                firstSlideId: 'only',
                message: 'Summary test',
                projectId: t.info.id
            });
            expect(
                after.every(
                    (row) =>
                        !('content' in row) &&
                        !('canvasHistory' in row) &&
                        !('_id' in row) &&
                        row.stageId === 'wide'
                )
            ).toBe(true);
        })
);
