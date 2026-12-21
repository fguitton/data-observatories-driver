import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CommitsCollection, VersionsCollection } from '@repo/db/collections';
import { workspaceCollections } from '@repo/db/project-library';
import { MongoClient, ObjectId } from 'mongodb';

import type { WorkspaceDocuments } from '../collections';
import { commitFiles, createSourceBranch, gitHttp, gitIdentity, projectPushPolicy } from './git';
import type { MergeDeps } from './mergeIntoMain';
import { readPackParts } from './packIndex';
import { landPush } from './pushedMerge';
import { pairPush } from './pushVersion';
import { reopenExperiment } from './reopen';
import { saveVersion } from './saveVersion';
import { repository, type Head } from './store';

const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');

type Slides = Parameters<CommitsCollection['updateSlides']>[1];
type Repo = ReturnType<typeof repository>;
const shape = (numericId: number, config: Record<string, unknown> = {}) => ({
    numericId,
    type: 'shape',
    shape: 'rect',
    fill: '#000000',
    config: { zIndex: numericId, cx: 0, cy: 0, width: 10, height: 10, visible: true, ...config }
});
const start: Slides = [
    { id: 'intro', order: 0, name: 'Intro', layers: [shape(1), shape(2)] },
    { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
];
const moved = (config: Record<string, unknown>): Slides => [
    { id: 'intro', order: 0, name: 'Intro', layers: [shape(1, config), shape(2)] },
    { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
];

type Db = ReturnType<MongoClient['db']> & { dir: string };
async function withDb(work: (db: Db) => Promise<void>) {
    const client = new MongoClient(uri!);
    const db = client.db('pushed_' + new ObjectId());
    const dir = await mkdtemp(join(tmpdir(), 'pushed-merge-'));
    try {
        await work(Object.assign(db, { dir }));
    } finally {
        await db.dropDatabase();
        await client.close();
        await rm(dir, { recursive: true, force: true });
    }
}

/** A developer's local clone: Git commands run in a bare repository of the project's packs. */
function local(dir: string) {
    const git = (args: string[], input: string | Buffer = '') => {
        const run = spawnSync('git', args, {
            cwd: dir,
            input,
            env: {
                PATH: process.env.PATH,
                HOME: dir,
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_AUTHOR_NAME: 'Dev',
                GIT_AUTHOR_EMAIL: 'dev@example.test',
                GIT_COMMITTER_NAME: 'Dev',
                GIT_COMMITTER_EMAIL: 'dev@example.test'
            }
        });
        if (run.status !== 0) throw Error('git ' + args[0] + ': ' + run.stderr.toString());
        return run.stdout;
    };
    git(['init', '--quiet', '--bare', '--object-format=sha1']);
    return {
        git,
        async fetch(repo: Repo, head: Head) {
            for (const key of await readPackParts(repo, head.pack))
                git(['index-pack', '--stdin'], await repo.read(key));
        },
        /** A merge commit with these parents, on the first parent's tree. */
        merge(...parents: string[]) {
            return git(
                ['commit-tree', parents[0] + '^{tree}', ...parents.flatMap((p) => ['-p', p])],
                'Merge\n'
            )
                .toString()
                .trim();
        },
        commit(parent: string) {
            return git(['commit-tree', parent + '^{tree}', '-p', parent], 'Local\n')
                .toString()
                .trim();
        }
    };
}

async function setUp(db: Db) {
    const commits = new CommitsCollection(db);
    const versions = new VersionsCollection(db);
    const ws = workspaceCollections<WorkspaceDocuments>(db);
    const project = String(new ObjectId());
    const main = repository(ws, null, project);
    const audits: Record<string, string | boolean>[] = [];
    const deps: MergeDeps = {
        workspace: ws,
        storage: null,
        commits,
        versions,
        flush: async () => true,
        serialize: (_id, task) => task(),
        relay: () => {},
        build: async () => [],
        announce: async () => {}
    };
    async function code(repo: Repo, text: string) {
        const head = await repo.head();
        const entry = await repo.entry('src/a.ts', text);
        return commitFiles(repo, { ...head, files: [entry], dirty: true }, 'Change');
    }
    async function edit(head: string, slides: Slides) {
        const row = (await commits.findById(head))!;
        await commits.updateSlides(head, slides, row.contentRevision ?? 0);
    }
    /** Saves a working copy as a version on the commit its branch is on, as Save version does. */
    async function save(head: string, message: string) {
        const row = (await commits.findById(head))!;
        const versionId = versions.newId();
        const commitId = await commits.saveHeadSnapshot(head, row.contentRevision ?? 0, {
            projectId: project,
            stageId: 'wide',
            ...(row.workspaceBranch ? { workspaceBranch: row.workspaceBranch } : {}),
            parentId: row.parentId,
            authorEmail: 'editor@example.test',
            message,
            content: row.content,
            isAutoSave: false,
            isMutableHead: false,
            versionId
        });
        const branch = row.workspaceBranch ?? '';
        await db.client.withSession(async (session) =>
            versions.stage(session, versionId, {
                projectId: project,
                branch,
                kind: 'save',
                git: true,
                message,
                authorEmail: 'editor@example.test',
                snapshots: [{ stageId: 'wide', commitId }],
                sourceCommit: (await (branch ? main.at(branch) : main).head()).commit,
                build: { status: 'passed' }
            })
        );
        return commitId;
    }
    const mainHead = await commits.insert({
        projectId: project,
        stageId: 'wide',
        parentId: null,
        authorEmail: 'editor@example.test',
        message: 'HEAD',
        content: { slides: start },
        isAutoSave: false,
        isMutableHead: true
    });
    await code(main, 'a\n');
    const v1 = await save(mainHead.id, 'Start');
    /** An experiment as Studio makes one, from `from`'s code and main's first version. */
    async function experiment(name: string, from: Head, snapshot = v1) {
        const base = (await commits.findById(snapshot))!;
        const created = await createSourceBranch(main, from, name);
        const key = created._id.slice(25);
        const { commit } = await commits.insertBranchWorkingCopy({
            workspaceBranch: key,
            projectId: project,
            stageId: 'wide',
            parentId: snapshot,
            authorEmail: 'editor@example.test',
            message: 'HEAD',
            content: base.content,
            isAutoSave: false,
            isMutableHead: true
        });
        return { key, head: commit.id, repo: main.at(key) };
    }
    const info = { id: project, stages: [{ id: 'wide', name: 'Wide', headCommitId: mainHead.id }] };
    // oxlint-disable-next-line repo/no-direct-db-collection -- seed only the persisted stage pointers in this disposable database
    await db.collection('projects').insertOne({
        _id: new ObjectId(project),
        _version: 3,
        workspaceVersion: 1,
        stages: info.stages.map((s) => ({ ...s, headCommitId: new ObjectId(s.headCommitId) }))
    });
    const clone = local(db.dir);
    /** Pushes `next` to a branch over the project's Git URL; returns Git's report. */
    async function push(name: string, old: string, next: string, protect = false) {
        const ref = 'refs/heads/' + name;
        const line = old + ' ' + next + ' ' + ref + '\0report-status\n';
        const pkt = (Buffer.byteLength(line) + 4).toString(16).padStart(4, '0') + line + '0000';
        const pack = clone.git(
            ['pack-objects', '--stdout', '--revs'],
            next + '\n' + (old === '0'.repeat(40) ? '' : '^' + old + '\n')
        );
        const response = await gitHttp(
            main,
            await main.head(),
            new Request('http://vizzy.invalid/git-receive-pack', {
                method: 'POST',
                body: Buffer.concat([Buffer.from(pkt), pack])
            }),
            'git-receive-pack',
            {
                by: 'dev@example.test',
                pair: async (head, session) => {
                    await pairPush({ commits, versions }, info, head, session);
                },
                reopen: async (ref, archived, common, patch) =>
                    reopenExperiment(
                        { commits, versions, workspace: ws },
                        info,
                        main,
                        await main.head(),
                        ref,
                        archived,
                        await versions.find({
                            projectId: project,
                            branch: '',
                            sourceCommit: common
                        }),
                        patch,
                        'dev@example.test',
                        async (_, details) => {
                            audits.push(details);
                        }
                    ),
                // Exercise the landing transaction independently of the public endpoint policy.
                authorize: (target, empty) =>
                    protect ? projectPushPolicy(target, empty, false) : null,
                land: async (landing) =>
                    (
                        await landPush(deps, info, {
                            ...landing,
                            by: 'dev@example.test',
                            record: async (_session, details) => void audits.push(details)
                        })
                    ).head,
                changed: () => {}
            }
        );
        return Buffer.from(await response.arrayBuffer()).toString();
    }
    const branchVersions = async (branch: string) =>
        (await versions.find({ projectId: project, branch })).length;
    return {
        commits,
        versions,
        main,
        deps,
        mainHead: mainHead.id,
        v1,
        info,
        audits,
        code,
        edit,
        save,
        experiment,
        clone,
        push,
        branchVersions
    };
}

test.skipIf(!uri)(
    'a pushed Git merge of an experiment into main merges its slides and archives it (VER-60)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const a = await t.experiment('lena/rework', await t.main.head());
            // The receiving branch has saved both changes.
            const unsaved = moved({ cx: 50 });
            unsaved[1]!.layers = [{ ...shape(1), fill: '#00ff00' }];
            await t.edit(t.mainHead, unsaved);
            const mainVersion = await t.save(t.mainHead, 'Move and recolour');
            // The experiment resizes shape 1 and changes code, saved as a version.
            await t.edit(a.head, moved({ width: 99 }));
            const aCode = await t.code(a.repo, 'b\n');
            const aVersion = await t.save(a.head, 'Resize');

            const mainCode = await t.main.head();
            await t.clone.fetch(t.main, mainCode);
            await t.clone.fetch(a.repo, aCode);
            const merge = t.clone.merge(mainCode.commit, aCode.commit);
            expect(await t.push('main', mainCode.commit, merge)).toContain('ok refs/heads/main');

            const pushed = await t.main.head();
            expect(pushed.commit).toBe(merge);
            expect(pushed.lastPush?.slides).toEqual({
                from: 'lena/rework',
                merged: true,
                conflicts: 0,
                archived: true
            });
            const head = (await t.commits.findById(t.mainHead))!;
            const intro = head.content.slides[0]!.layers.find((l) => l.numericId === 1)!;
            expect(intro.config).toMatchObject({ cx: 50, width: 99 });
            // Main's saved recolour is kept, in the merge version.
            expect(head.content.slides[1]!.layers[0]).toMatchObject({ fill: '#00ff00' });
            const snapshot = (await t.commits.findById(head.parentId!))!;
            expect(snapshot).toMatchObject({
                parentId: mainVersion,
                mergeParentId: aVersion,
                message: 'Merged lena/rework',
                authorEmail: 'dev@example.test',
                isMutableHead: false
            });
            const version = (await t.versions.findById(snapshot.versionId!))!;
            expect(version).toMatchObject({
                branch: '',
                kind: 'merge',
                git: true,
                sourceCommit: merge,
                build: { status: 'passed' }
            });
            expect(await a.repo.head()).toMatchObject({
                gitHidden: true,
                lastArchive: { reason: 'merged', by: 'dev@example.test', at: expect.any(Number) }
            });
            expect(t.audits).toEqual([
                { branch: a.key, event: 'GIT_MERGE_SLIDES_MERGED', merged: true, hidden: true }
            ]);
        })
);

test.skipIf(!uri)(
    'conflicting slides wait in Studio: the push lands, main keeps its slides and the experiment stays open',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const a = await t.experiment('lena/rework', await t.main.head());
            await t.edit(t.mainHead, moved({ cx: 5 }));
            await t.save(t.mainHead, 'Main');
            await t.edit(a.head, moved({ cx: 9 }));
            const aCode = await t.code(a.repo, 'b\n');
            await t.save(a.head, 'Branch');
            const before = (await t.commits.findById(t.mainHead))!;
            const versions = await t.branchVersions('');

            const mainCode = await t.main.head();
            await t.clone.fetch(t.main, mainCode);
            await t.clone.fetch(a.repo, aCode);
            const merge = t.clone.merge(mainCode.commit, aCode.commit);
            expect(await t.push('main', mainCode.commit, merge)).toContain('ok refs/heads/main');

            const pushed = await t.main.head();
            expect(pushed.commit).toBe(merge);
            expect(pushed.lastPush?.slides).toEqual({
                from: 'lena/rework',
                merged: false,
                conflicts: 1,
                archived: false
            });
            const head = (await t.commits.findById(t.mainHead))!;
            expect(head.parentId).toBe(before.parentId);
            expect(head.content.slides).toEqual(before.content.slides);
            expect(await t.branchVersions('')).toBe(versions);
            expect((await a.repo.head()).gitHidden).toBeFalsy();
            expect(t.audits).toEqual([]);
        })
);

test.skipIf(!uri)(
    'merging main into an experiment in Git merges main’s slides and never archives main',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const a = await t.experiment('lena/rework', await t.main.head());
            await t.edit(a.head, moved({ width: 99 }));
            const aCode = await t.code(a.repo, 'b\n');
            const aVersion = await t.save(a.head, 'Resize');
            await t.edit(t.mainHead, moved({ cx: 50 }));
            const mainCode = await t.code(t.main, 'c\n');
            const mainVersion = await t.save(t.mainHead, 'Move');

            await t.clone.fetch(t.main, mainCode);
            await t.clone.fetch(a.repo, aCode);
            const merge = t.clone.merge(aCode.commit, mainCode.commit);
            expect(await t.push('lena/rework', aCode.commit, merge)).toContain(
                'ok refs/heads/lena/rework'
            );

            const pushed = await a.repo.head();
            expect(pushed.commit).toBe(merge);
            expect(pushed.lastPush?.slides).toEqual({
                from: 'main',
                merged: true,
                conflicts: 0,
                archived: false
            });
            const head = (await t.commits.findById(a.head))!;
            const intro = head.content.slides[0]!.layers.find((l) => l.numericId === 1)!;
            expect(intro.config).toMatchObject({ cx: 50, width: 99 });
            const snapshot = (await t.commits.findById(head.parentId!))!;
            expect(snapshot).toMatchObject({
                workspaceBranch: a.key,
                parentId: aVersion,
                mergeParentId: mainVersion
            });
            expect(await t.versions.findById(snapshot.versionId!)).toMatchObject({
                branch: a.key,
                kind: 'merge',
                sourceCommit: merge
            });
            expect((await t.main.head()).gitHidden).toBeFalsy();
            expect(pushed.gitHidden).toBeFalsy();
            expect(t.audits).toEqual([
                { branch: 'main', event: 'GIT_MERGE_SLIDES_MERGED', merged: true }
            ]);
        })
);

test.skipIf(!uri)(
    'several experiments at one commit require review regardless of save order',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const a = await t.experiment('lena/rework', await t.main.head());
            const aCode = await t.code(a.repo, 'b\n');
            // A second experiment on the same commit, saved after the first.
            const c = await t.experiment('tom/copy', aCode);
            await t.edit(a.head, moved({ width: 99 }));
            await t.save(a.head, 'Resize');
            await Bun.sleep(5);
            await t.edit(c.head, moved({ cy: 7 }));
            await t.save(c.head, 'Lower');

            const mainCode = await t.main.head();
            await t.clone.fetch(t.main, mainCode);
            await t.clone.fetch(a.repo, aCode);
            const merge = t.clone.merge(mainCode.commit, aCode.commit);
            expect(await t.push('main', mainCode.commit, merge)).toContain('ok refs/heads/main');

            expect((await t.main.head()).lastPush?.slides).toMatchObject({
                merged: false,
                archived: false,
                reason: expect.stringContaining('Several branches')
            });
            expect((await t.commits.findById(t.mainHead))!.parentId).toBe(t.v1);
            expect((await c.repo.head()).gitHidden).toBeFalsy();
            expect((await a.repo.head()).gitHidden).toBeFalsy();
        })
);

test.skipIf(!uri)(
    'a merge of a commit that is no experiment’s tip lands as an ordinary push',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const a = await t.experiment('lena/rework', await t.main.head());
            await t.edit(a.head, moved({ width: 99 }));
            const older = await t.code(a.repo, 'b\n');
            await t.save(a.head, 'Resize');
            // The experiment has moved on since the commit the developer merges.
            await t.code(a.repo, 'c\n');
            const before = (await t.commits.findById(t.mainHead))!;
            const versions = await t.branchVersions('');

            const mainCode = await t.main.head();
            await t.clone.fetch(t.main, mainCode);
            await t.clone.fetch(a.repo, older);
            const outside = t.clone.commit(mainCode.commit);
            const merge = t.clone.merge(t.clone.merge(mainCode.commit, outside), older.commit);
            expect(await t.push('main', mainCode.commit, merge)).toContain('ok refs/heads/main');

            const pushed = await t.main.head();
            expect(pushed.commit).toBe(merge);
            expect(pushed.lastPush).toEqual({
                by: 'dev@example.test',
                commit: merge,
                version: mainCode.version + 1
            });
            const latest = await t.versions.latest(t.info.id, '');
            expect(latest).toMatchObject({
                kind: 'push',
                git: true,
                sourceCommit: merge,
                authorEmail: 'dev@example.test',
                build: { status: 'pending' }
            });
            const snapshot = latest!.snapshots[0]!.commitId;
            expect(await t.commits.findById(snapshot)).toMatchObject({
                parentId: before.parentId,
                content: before.content
            });
            expect(await t.commits.findById(t.mainHead)).toMatchObject({
                parentId: snapshot,
                content: before.content
            });
            expect(await t.branchVersions('')).toBe(versions + 1);
            expect((await a.repo.head()).gitHidden).toBeFalsy();
            expect(t.audits).toEqual([]);
        })
);

for (const reason of [
    'missing program',
    'later source edits',
    'later destination edits',
    'new source code'
] as const) {
    test.skipIf(!uri)(
        'a pushed merge keeps both drafts and requests review for ' + reason,
        async () =>
            withDb(async (db) => {
                const t = await setUp(db);
                const a = await t.experiment('lena/rework', await t.main.head());
                const slide = moved({ width: 99 });
                if (reason === 'missing program')
                    slide[0]!.program = { kind: 'slide', name: 'dashboard' };
                await t.edit(a.head, slide);
                let code = await t.code(a.repo, 'b\n');
                await t.save(a.head, 'Resize');
                if (reason === 'later source edits') await t.edit(a.head, moved({ width: 123 }));
                if (reason === 'later destination edits')
                    await t.edit(t.mainHead, moved({ cx: 56 }));
                if (reason === 'new source code') code = await t.code(a.repo, 'c\n');
                const mainCode = await t.main.head();
                await t.clone.fetch(t.main, mainCode);
                await t.clone.fetch(a.repo, code);
                const merge = t.clone.merge(mainCode.commit, code.commit);
                const before = await Promise.all([
                    t.commits.findById(t.mainHead),
                    t.commits.findById(a.head)
                ]);
                expect(await t.push('main', mainCode.commit, merge)).toContain(
                    'ok refs/heads/main'
                );
                expect(await t.main.head()).toMatchObject({
                    commit: merge,
                    lastPush: {
                        slides: { merged: false, archived: false, reason: expect.any(String) }
                    }
                });
                expect(
                    await Promise.all([t.commits.findById(t.mainHead), t.commits.findById(a.head)])
                ).toEqual(before);
                expect(await t.branchVersions('')).toBe(1);
                expect((await a.repo.head()).gitHidden).toBeFalsy();
                expect(t.audits).toEqual([]);
            })
    );
}

test('main requires an explicit, first import and experiments stay writable (VER-19)', () => {
    expect(projectPushPolicy('main', true, true)).toBeNull();
    expect(projectPushPolicy('main', true, false)).toContain('protected');
    expect(projectPushPolicy('main', false, true)).toContain('empty');
    expect(projectPushPolicy('test/import', true, true)).toContain('HEAD:main');
    expect(projectPushPolicy('test/experiment', false, false)).toBeNull();
});

test.skipIf(!uri)(
    'protected Git refuses a main fast-forward without moving it (VER-19)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const base = await t.main.head();
            await t.clone.fetch(t.main, base);
            const response = await t.push('main', base.commit, t.clone.commit(base.commit), true);
            expect(response).toContain('ng refs/heads/main Main is protected.');
            expect((await t.main.head()).commit).toBe(base.commit);
            expect(t.audits).toHaveLength(0);
        })
);

test.skipIf(!uri)(
    'Studio commits identify the contributor and version without disclosing login details (VER-32)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const repo = t.main;
            const author = { id: 'private-user-id', name: 'Lee Test' };
            await repo.save(await repo.head(), {
                files: [await repo.entry('src/a.ts', 'export const a=1;')],
                dirty: true
            });
            const saved = await saveVersion(t.deps, {
                project: t.info,
                branch: '',
                actor: 'lee@example.test',
                author,
                message: 'Edit a'
            });
            expect(saved?.git).toBe(true);
            const code = await repo.head();
            await t.clone.fetch(repo, code);
            const details = t.clone
                .git(['show', '-s', '--format=%an %ae %B', code.commit])
                .toString();
            expect(details).toContain('Lee Test ' + gitIdentity(author).email);
            expect(details).toContain('Vizzy-Version: ' + saved!.id);
            expect(details).not.toContain('example.test');
            expect(details).not.toContain(author.id);
            expect(gitIdentity({ ...author, name: 'lee@example.test' }).name).not.toContain('@');
        })
);

test.skipIf(!uri)(
    'a stale visual editor cannot write to an archived experiment (VER-16)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const branch = await t.experiment('test/guard', await t.main.head());
            const toggle = async (hidden: boolean) => {
                const ref = await branch.repo.head();
                await t.deps.workspace.client.withSession((session) =>
                    session.withTransaction(() => branch.repo.changeRef(ref, { hidden }, session))
                );
            };
            await t.edit(branch.head, moved({ cx: 1 }));
            await toggle(true);
            await expect(t.edit(branch.head, moved({ cx: 2 }))).rejects.toThrow('archived');
            expect((await t.commits.findById(branch.head))!.content.slides).toEqual(
                moved({ cx: 1 })
            );
            await toggle(false);
            await t.edit(branch.head, moved({ cx: 3 }));
        })
);

test.skipIf(!uri)('only one editor can resolve the shared starting version (VER-56)', async () =>
    withDb(async (db) => {
        const t = await setUp(db);
        const head = await t.main.head();
        const pending = await t.main.createNamed('test/pending', {
            ...head,
            origin: { via: 'git', at: Date.now(), by: 'dev@example.test', pending: true }
        });
        const key = pending._id.slice(25);
        const repo = t.main.at(key);
        await expect(
            saveVersion(t.deps, {
                project: t.info,
                actor: 'dev@example.test',
                branch: key,
                message: 'No basis'
            })
        ).rejects.toThrow('starting slide');
        const race = await Promise.allSettled(
            ['first', 'second'].map((id) =>
                t.deps.workspace.client.withSession((session) =>
                    session.withTransaction(() => repo.setBase(pending, id, session))
                )
            )
        );
        expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const after = await repo.head();
        expect(after.origin?.pending).toBeUndefined();
        expect(after.commit).toBe(head.commit);
        expect(after.origin?.by).toBe('dev@example.test');
        expect((await repo.refs()).find((r) => r.key === key)?.origin).toEqual(after.origin);
    })
);

for (const condition of ['clean', 'draft', 'shared SHA'] as const)
    test.skipIf(!uri)(
        'pushing an archived branch with a ' + condition + ' base preserves history (VER-62)',
        async () =>
            withDb(async (db) => {
                const t = await setUp(db);
                const main = await t.main.head();
                const name = 'test/reopen';
                const a = await t.experiment(name, main);
                if (condition === 'draft') await t.edit(a.head, moved({ cy: 12 }));
                if (condition === 'shared SHA') {
                    await t.edit(t.mainHead, moved({ cy: 8 }));
                    await t.save(t.mainHead, 'Another slide version at the same SHA');
                }
                const base = await a.repo.head();
                await t.deps.workspace.client.withSession((session) =>
                    session.withTransaction(() => a.repo.changeRef(base, { hidden: true }, session))
                );
                await t.clone.fetch(t.main, main);
                const next = t.clone.commit(main.commit);
                const status = await t.push(name, '0'.repeat(40), next, true);
                const result = await a.repo.head();
                if (condition !== 'draft') {
                    expect(status).toContain('ok refs/heads/' + name);
                    expect(result.gitHidden).toBe(false);
                    expect(result.commit).toBe(next);
                    expect(result.reopened?.number).toBe(condition === 'shared SHA' ? 2 : 1);
                    expect(t.audits.at(-1)?.event).toBe('BRANCH_REOPENED');
                } else {
                    expect(status).toContain('ng refs/heads/' + name);
                    expect(result.gitHidden).toBe(true);
                    expect(result.commit).toBe(main.commit);
                    expect(t.audits).toHaveLength(0);
                }
                const row = await t.commits.findById(a.head);
                expect(row?.parentId).toBe(
                    condition === 'shared SHA'
                        ? (await t.commits.findById(t.mainHead))?.parentId
                        : t.v1
                );
                expect(row?.content.slides).toEqual(
                    condition === 'draft'
                        ? moved({ cy: 12 })
                        : condition === 'shared SHA'
                          ? moved({ cy: 8 })
                          : start
                );
            })
    );

test.skipIf(!uri)(
    'a tip push on each of two Studio forks retains the chosen visual version at the same Git commit',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const code = await t.main.head();
            await t.edit(t.mainHead, moved({ cy: 40 }));
            const v2 = await t.save(t.mainHead, 'Only the slides moved');
            const a = await t.experiment('studio/v1', code, t.v1);
            const b = await t.experiment('studio/v2', code, v2);
            await t.clone.fetch(t.main, code);
            const tip = t.clone.commit(t.clone.commit(code.commit));
            for (const [experiment, base, name, slides] of [
                [a, t.v1, 'studio/v1', start],
                [b, v2, 'studio/v2', moved({ cy: 40 })]
            ] as const) {
                expect(await t.push(name, code.commit, tip, true)).toContain(
                    'ok refs/heads/' + name
                );
                expect(await t.branchVersions(experiment.key)).toBe(1);
                const version = (await t.versions.latest(t.info.id, experiment.key))!;
                expect(version).toMatchObject({
                    sourceCommit: tip,
                    kind: 'push',
                    parents: [(await t.commits.findById(base))!.versionId]
                });
                await t.edit(experiment.head, moved({ cx: 88 }));
                const copy = (await t.commits.findById(version.snapshots[0]!.commitId))!;
                expect(copy.parentId).toBe(base);
                expect(copy.content.slides).toEqual(slides);
            }
            expect((await t.main.head()).commit).toBe(code.commit);
            expect((await t.commits.findById(t.mainHead))?.parentId).toBe(v2);
        })
);
