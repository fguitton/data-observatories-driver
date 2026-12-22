import { expect, test } from 'bun:test';

import { CommitsCollection, VersionsCollection } from '@repo/db/collections';
import { workspaceCollections } from '@repo/db/project-library';
import { MongoClient, ObjectId } from 'mongodb';

import { makeScopeLabel, type Layer } from '~/lib/types';

import type { WorkspaceDocuments } from '../collections';
import { Canvas } from '../yjs/canvas';
import { fingerprint } from '../yjs/canvasFingerprint';
import { commitFiles, createSourceBranch } from './git';
import {
    branchDivergence,
    mergeIntoMain,
    saveMainSlides,
    type CanvasDelta,
    type MergeChange,
    type MergeDeps
} from './mergeIntoMain';
import { getReview, shareReview } from './mergeReviews';
import { CodeUnavailable, repository, WorkspaceError, type Head } from './store';

const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');

type Slides = Parameters<CommitsCollection['updateSlides']>[1];
const shape = (numericId: number, config: Record<string, unknown> = {}) => ({
    numericId,
    type: 'shape',
    shape: 'rect',
    fill: '#000000',
    config: { zIndex: numericId, cx: 0, cy: 0, width: 10, height: 10, visible: true, ...config }
});
const lines = (...rows: string[]) => rows.join('\n') + '\n';

async function setUp(db: ReturnType<MongoClient['db']>) {
    const commits = new CommitsCollection(db);
    const stored = workspaceCollections<WorkspaceDocuments>(db);
    // A fault to inject: main's code write fails, after the merged slides were written.
    const fault = { codeWrite: false };
    const heads = new Proxy(stored.heads, {
        get(target, key, receiver) {
            if (key === 'updateOne' && fault.codeWrite)
                return (...args: Parameters<typeof target.updateOne>) => {
                    if (!((args[0] as { _id?: string })._id ?? '').includes(':'))
                        throw Error('The server stopped.');
                    return target.updateOne(...args);
                };
            const value = Reflect.get(target, key, receiver) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
    const ws = { ...stored, heads };
    const project = String(new ObjectId());
    const main = repository(ws, null, project);
    const relayed: CanvasDelta[] = [];
    const announced: MergeChange[] = [];
    const build = {
        fails: '',
        crashes: false,
        unavailable: false,
        busy: false,
        programs: [] as { kind: string; name: string }[]
    };
    const deps: MergeDeps = {
        workspace: ws,
        storage: null,
        commits,
        versions: new VersionsCollection(db),
        flush: async () => true,
        serialize: (_id, task) => task(),
        relay: (delta) => void relayed.push(delta),
        build: async () => {
            if (build.unavailable) throw new CodeUnavailable();
            if (build.busy) throw new WorkspaceError('Git is busy', 503);
            if (build.fails) throw new WorkspaceError(build.fails, 422);
            if (build.crashes)
                throw Object.assign(new Error('connection to mongo:27017 closed'), {
                    code: 'ECONNRESET'
                });
            return build.programs;
        },
        announce: async (change) => void announced.push(change)
    };
    async function code(repo: ReturnType<typeof repository>, files: Record<string, string>) {
        const head = await repo.head();
        const entries = await Promise.all(
            Object.entries(files).map(([path, text]) => repo.entry(path, text))
        );
        return commitFiles(repo, { ...head, files: entries, dirty: true }, 'Change');
    }
    async function edit(head: string, slides: Slides, checkpoints?: never[]) {
        const row = (await commits.findById(head))!;
        await commits.updateSlides(head, slides, row.contentRevision ?? 0, undefined, checkpoints);
    }
    async function save(head: string, message: string) {
        const row = (await commits.findById(head))!;
        const versionId = deps.versions.newId();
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
            // Saved as a version, as Save version leaves it.
            versionId
        });
        const branch = row.workspaceBranch ?? '';
        await db.client.withSession(async (session) =>
            deps.versions.stage(session, versionId, {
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
    // Main: one saved version of slide "intro" with two shapes, and code with one file.
    const start: Slides = [
        { id: 'intro', order: 0, name: 'Intro', layers: [shape(1), shape(2)] },
        { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
    ];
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
    await code(main, { 'src/a.ts': lines('a', 'b', 'c', 'd') });
    const v1 = await save(mainHead.id, 'Start');
    // The branch, as Studio makes one: Git ref from main's code, slides from main's version.
    const created = await createSourceBranch(main, await main.head(), 'lena/rework');
    const key = created._id.slice(25);
    const { commit: branchHead } = await commits.insertBranchWorkingCopy({
        workspaceBranch: key,
        projectId: project,
        stageId: 'wide',
        parentId: v1,
        authorEmail: 'editor@example.test',
        message: 'HEAD',
        content: { slides: start },
        isAutoSave: false,
        isMutableHead: true
    });
    const info = {
        id: project,
        stages: [{ id: 'wide', name: 'Wide', headCommitId: mainHead.id }]
    };
    // oxlint-disable-next-line repo/no-direct-db-collection -- seed only the persisted stage pointers in this disposable database
    await db.collection('projects').insertOne({
        _id: new ObjectId(project),
        _version: 3,
        workspaceVersion: 1,
        stages: info.stages.map((s) => ({ ...s, headCommitId: new ObjectId(s.headCommitId) }))
    });
    const expected = async () => ({
        main: (await main.head()).version,
        branch: (await main.at(key).head()).version
    });
    return {
        commits,
        main,
        key,
        mainHead: mainHead.id,
        branchHead: branchHead.id,
        v1,
        info,
        deps,
        relayed,
        announced,
        fault,
        build,
        code,
        edit,
        save,
        expected
    };
}

async function withDb(work: (db: ReturnType<MongoClient['db']>) => Promise<void>) {
    const client = new MongoClient(uri!);
    const db = client.db('merge_' + new ObjectId());
    try {
        await work(db);
    } finally {
        await db.dropDatabase();
        await client.close();
    }
}
const text = async (repo: ReturnType<typeof repository>, head: Head, path: string) =>
    (await repo.read(head.files.find((f) => f.path === path)!.hash)).toString();

test.skipIf(!uri)(
    'Merge into main brings both sides’ slides and code together as a merge version (VER-18, VER-20, VER-21, VER-23)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            // Main: a saved version moving shape 1, an unsaved recolour of the map's shape, and code.
            await t.edit(t.mainHead, [
                { id: 'intro', order: 0, name: 'Intro', layers: [shape(1, { cx: 50 }), shape(2)] },
                { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
            ]);
            const mainVersion = await t.save(t.mainHead, 'Move shape');
            await t.edit(t.mainHead, [
                { id: 'intro', order: 0, name: 'Intro', layers: [shape(1, { cx: 50 }), shape(2)] },
                {
                    id: 'map',
                    order: 1,
                    name: 'Map',
                    layers: [{ ...shape(1), fill: '#00ff00' }]
                }
            ]);
            await t.code(t.main, { 'src/a.ts': lines('A', 'b', 'c', 'd') });
            // Branch: resizes shape 1, adds a slide, and changes another line of code.
            await t.edit(t.branchHead, [
                {
                    id: 'intro',
                    order: 0,
                    name: 'Intro',
                    layers: [shape(1, { width: 99 }), shape(2)]
                },
                { id: 'added', order: 1, name: 'Added', layers: [] },
                { id: 'map', order: 2, name: 'Map', layers: [shape(1)] }
            ]);
            await t.code(t.main.at(t.key), { 'src/a.ts': lines('a', 'b', 'c', 'D') });
            const branchVersion = await t.save(t.branchHead, 'Resize and add');

            const [before] = await branchDivergence(t.deps, t.info, 'wide');
            expect(before).toEqual({
                key: t.key,
                slides: { known: true, base: t.v1, ahead: 1, behind: 1 },
                code: { ahead: 1, behind: 1 },
                base: { number: 1, releaseNumber: null }
            });

            const merged = await mergeIntoMain(t.deps, {
                project: t.info,
                branch: t.key,
                expected: await t.expected(),
                actor: 'amira@example.test'
            });
            expect(merged.code).toBe('merge');

            const head = (await t.commits.findById(t.mainHead))!;
            expect(head.content.slides.map((s) => s.id)).toEqual(['intro', 'added', 'map']);
            const intro = head.content.slides[0]!.layers.find((l) => l.numericId === 1)!;
            expect(intro.config).toMatchObject({ cx: 50, width: 99 });
            // Main's unsaved recolour was saved as a version first, and is kept.
            expect(head.content.slides[2]!.layers[0]).toMatchObject({ fill: '#00ff00' });
            const version = (await t.commits.findById(merged.versions[0]!.id))!;
            const saved = (await t.commits.findById(version.parentId!))!;
            expect(saved.message).toBe('Saved before merging lena/rework');
            expect(saved.parentId).toBe(mainVersion);
            expect(version).toMatchObject({
                message: 'Merged lena/rework',
                mergeParentId: branchVersion,
                authorEmail: 'amira@example.test'
            });
            expect(head.parentId).toBe(version.id);
            const mainCode = await t.main.head();
            expect(await text(t.main, mainCode, 'src/a.ts')).toBe(lines('A', 'b', 'c', 'D'));

            // Afterwards the experiment is archived, so it is no longer compared with main.
            expect((await t.main.at(t.key).head()).gitHidden).toBe(true);
            expect(await branchDivergence(t.deps, t.info, 'wide')).toEqual([]);
        })
);

test.skipIf(!uri)(
    'open editors of a merged slide receive the change, and the stored canvas matches the slide',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            // Main's intro slide is open in an editor: it has a canvas checkpoint.
            const label = makeScopeLabel(t.info.id, t.mainHead, 'intro');
            const live = new Canvas(label, [shape(1), shape(2)] as unknown as Layer[]);
            const layers = live.project(new Map());
            const record = {
                slideId: 'intro',
                update: live.checkpoint(),
                fingerprint: fingerprint(layers)
            };
            await t.edit(
                t.mainHead,
                [
                    { id: 'intro', order: 0, name: 'Intro', layers: layers as never },
                    { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
                ],
                [record as never]
            );
            await t.edit(t.branchHead, [
                { id: 'intro', order: 0, name: 'Intro', layers: [shape(1, { cx: 7 }), shape(2)] },
                { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
            ]);
            await t.save(t.branchHead, 'Move');
            await mergeIntoMain(t.deps, {
                project: t.info,
                branch: t.key,
                expected: await t.expected(),
                actor: 'amira@example.test'
            });

            const head = (await t.commits.readCanvasHead(t.mainHead))!;
            const stored = head.content.slides.find((s) => s.id === 'intro')!.layers;
            const checkpoint = head.checkpoints.find((c) => c.slideId === 'intro')!;
            expect(checkpoint.fingerprint).toBe(fingerprint(stored));
            expect(t.relayed.length).toBeGreaterThan(0);
            for (const delta of t.relayed) live.receive(Buffer.from(delta.bytes, 'base64'));
            expect(live.project(new Map())).toEqual(stored as never);
            expect(stored.find((l) => l.numericId === 1)!.config).toMatchObject({ cx: 7 });
        })
);

test.skipIf(!uri)(
    'a conflict, a failed build or unsaved code refuses the merge and leaves main untouched',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            await t.edit(t.mainHead, [
                { id: 'intro', order: 0, name: 'Intro', layers: [shape(1, { cx: 5 }), shape(2)] },
                { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
            ]);
            await t.code(t.main, { 'src/a.ts': lines('main', 'b', 'c', 'd') });
            await t.code(t.main.at(t.key), { 'src/a.ts': lines('branch', 'b', 'c', 'd') });
            await t.save(t.mainHead, 'Main');
            await t.edit(t.branchHead, [
                { id: 'intro', order: 0, name: 'Intro', layers: [shape(1, { cx: 9 }), shape(2)] },
                { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
            ]);
            await t.save(t.branchHead, 'Branch');
            const head = (await t.commits.findById(t.mainHead))!;
            const code = await t.main.head();
            const attempt = async () =>
                mergeIntoMain(t.deps, {
                    project: t.info,
                    branch: t.key,
                    expected: await t.expected(),
                    actor: 'amira@example.test'
                }).then(
                    () => ({ message: 'merged', conflicts: [] as { key: string; what: string }[] }),
                    (e: { message: string; conflicts?: { key: string; what: string }[] }) => e
                );
            const refused = await attempt();
            expect(refused.message).toBe('2 conflicts with main. Nothing changed.');
            expect(refused.conflicts).toMatchObject([
                {
                    key: 'slides:wide:intro/layer/1',
                    what: 'Wide, slide “Intro”: the shape layer’s position'
                },
                { key: 'code:src/a.ts', what: 'src/a.ts: changed on both sides' }
            ]);
            expect((await t.commits.findById(t.mainHead))!.contentRevision).toBe(
                head.contentRevision
            );
            expect((await t.main.head()).version).toBe(code.version);

            // Without the conflicts, a build failure still refuses it.
            await t.code(t.main.at(t.key), { 'src/a.ts': lines('main', 'b', 'c', 'd'), x: '' });
            await t.edit(t.branchHead, [
                { id: 'intro', order: 0, name: 'Intro', layers: [shape(1, { cx: 5 }), shape(2)] },
                { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
            ]);
            await t.save(t.branchHead, 'Match main');
            t.build.fails = 'src/a.ts:1 Unexpected token.';
            expect((await attempt()).message).toBe(
                'The merged code doesn’t build, so nothing changed: src/a.ts:1 Unexpected token. Fix it on lena/rework, then merge.'
            );
            expect((await t.main.head()).version).toBe(code.version);
            expect((await t.commits.findById(t.mainHead))!.parentId).toBe(head.parentId);

            // Any other failure says plainly that the check didn't run; the log keeps the reason.
            t.build.fails = '';
            t.build.crashes = true;
            const quiet = console.error;
            console.error = () => {};
            try {
                const crashed = await attempt();
                expect(crashed.message).toBe(
                    'Couldn’t check that the merged code builds. Nothing changed. Try again.'
                );
                expect(crashed.message).not.toContain('mongo');
            } finally {
                console.error = quiet;
            }
            t.build.crashes = false;

            // A server that can't run code can't check the build: it says so, and still refuses.
            t.build.unavailable = true;
            expect((await attempt()).message).toBe(
                'This Vizzy server can’t run code, so it can’t check that the merged code builds. Nothing changed.'
            );
            // A build that could run but not now says why, and refuses too.
            t.build.unavailable = false;
            t.build.busy = true;
            expect((await attempt()).message).toBe(
                'Couldn’t check that the merged code builds: Git is busy. Nothing changed. Try again.'
            );
            expect((await t.main.head()).version).toBe(code.version);
            expect((await t.commits.findById(t.mainHead))!.parentId).toBe(head.parentId);
        })
);

test.skipIf(!uri)(
    'a new experiment does not leave main’s unsaved slides behind: they are saved as a version first (row 5)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const edited: Slides = [
                { id: 'intro', order: 0, name: 'Intro', layers: [shape(1, { cx: 3 })] }
            ];
            await t.edit(t.mainHead, edited);
            expect(
                await saveMainSlides(
                    t.deps,
                    t.info,
                    'Saved before starting x',
                    'amira@example.test'
                )
            ).not.toBeNull();
            const head = (await t.commits.findById(t.mainHead))!;
            const version = (await t.commits.findById(head.parentId!))!;
            expect(version).toMatchObject({
                message: 'Saved before starting x',
                isMutableHead: false,
                parentId: t.v1
            });
            expect(version.content.slides).toEqual(edited);
            // Nothing unsaved: nothing more is saved.
            expect(await saveMainSlides(t.deps, t.info, 'Again', 'amira@example.test')).toBeNull();
        })
);

test.skipIf(!uri)(
    'a merge that fails part way leaves main and the experiment exactly as they were',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            await t.edit(t.branchHead, [
                { id: 'intro', order: 0, name: 'Intro', layers: [shape(1, { cx: 7 }), shape(2)] },
                { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
            ]);
            await t.save(t.branchHead, 'Move');
            await t.code(t.main.at(t.key), { 'src/a.ts': lines('a', 'b', 'c', 'D') });
            const head = (await t.commits.findById(t.mainHead))!;
            const code = await t.main.head();
            const expected = await t.expected();
            // The merged slides are written, then main's code write fails.
            t.fault.codeWrite = true;
            const failed = await mergeIntoMain(t.deps, {
                project: t.info,
                branch: t.key,
                expected,
                actor: 'amira@example.test'
            }).catch((e: Error) => e);
            expect(failed).toMatchObject({ message: 'The server stopped.' });
            t.fault.codeWrite = false;
            const after = (await t.commits.findById(t.mainHead))!;
            expect(after.parentId).toBe(head.parentId);
            expect(after.content.slides).toEqual(head.content.slides);
            expect(
                (await t.commits.findByProjectStage(t.info.id, 'wide')).some(
                    (c) => c.message === 'Merged lena/rework'
                )
            ).toBe(false);
            expect((await t.main.head()).version).toBe(code.version);
            expect((await t.main.at(t.key).head()).gitHidden).toBeFalsy();
            expect(t.announced).toEqual([]);
            expect(t.relayed).toEqual([]);

            // Merging again works, with nothing left over from the failed attempt.
            const merged = await mergeIntoMain(t.deps, {
                project: t.info,
                branch: t.key,
                expected: await t.expected(),
                actor: 'amira@example.test'
            });
            expect(merged.versions).toHaveLength(1);
            expect(await text(t.main, await t.main.head(), 'src/a.ts')).toBe(
                lines('a', 'b', 'c', 'D')
            );
        })
);

test.skipIf(!uri)(
    'an editor’s merge archives the experiment, which Show archived can bring back (decision 15)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            await t.edit(t.branchHead, [
                { id: 'intro', order: 0, name: 'Intro', layers: [shape(1, { cx: 7 }), shape(2)] },
                { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
            ]);
            await t.save(t.branchHead, 'Move');
            // An editor who may not publish, so may not archive by hand.
            await mergeIntoMain(t.deps, {
                project: t.info,
                branch: t.key,
                expected: await t.expected(),
                actor: 'editor@example.test'
            });
            const archived = await t.main.at(t.key).head();
            expect(archived.gitHidden).toBe(true);
            expect(archived.lastArchive).toMatchObject({
                reason: 'merged',
                by: 'editor@example.test'
            });
            // Show archived lists it, with its name, and Restore brings it back.
            const listed = (await t.main.refs()).find((r) => r.key === t.key)!;
            expect(listed).toMatchObject({ name: 'lena/rework', gitHidden: true });
            await db.client.withSession((session) =>
                session.withTransaction(() =>
                    t.main.at(t.key).changeRef(archived, { hidden: false }, session)
                )
            );
            expect((await t.main.at(t.key).head()).gitHidden).toBe(false);
        })
);

test.skipIf(!uri)(
    'displays and editors showing main get the merged slide programs and code, and the merge is recorded',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const program = { kind: 'slide' as const, name: 'Chart' };
            await t.edit(t.branchHead, [
                { id: 'intro', order: 0, name: 'Intro', layers: [shape(1), shape(2)], program },
                { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
            ]);
            await t.save(t.branchHead, 'Chart');
            await t.code(t.main.at(t.key), { 'src/a.ts': lines('a', 'b', 'c', 'D') });
            t.build.programs = [{ kind: 'slide', name: 'Chart' }];
            const before = (await t.commits.findById(t.mainHead))!;
            const merged = await mergeIntoMain(t.deps, {
                project: t.info,
                branch: t.key,
                expected: await t.expected(),
                actor: 'amira@example.test'
            });
            expect(t.announced).toEqual([
                {
                    project: t.info.id,
                    slides: [
                        {
                            commitId: t.mainHead,
                            revision: (before.contentRevision ?? 0) + 1,
                            slides: [
                                { id: 'intro', name: 'Intro', order: 0, program },
                                { id: 'map', name: 'Map', order: 1 }
                            ],
                            changedPrograms: ['intro']
                        }
                    ],
                    code: merged.head
                }
            ]);
            expect(merged.head!.commit).toBe((await t.main.at(t.key).head()).commit);
            expect((await t.commits.findById(t.mainHead))!.contentRevision).toBe(
                (before.contentRevision ?? 0) + 1
            );
            // Code activity says who merged what.
            const [event] = await t.main.activity(Number.MAX_SAFE_INTEGER);
            expect(event).toMatchObject({ by: 'amira@example.test', merged: 'lena/rework' });
        })
);

test.skipIf(!uri)(
    'choosing a side for each conflict merges everything else as before (VER-22, VER-25)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            await t.edit(t.mainHead, [
                { id: 'intro', order: 0, name: 'Intro', layers: [shape(1, { cx: 5 }), shape(2)] },
                { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
            ]);
            await t.save(t.mainHead, 'Main');
            await t.edit(t.branchHead, [
                {
                    id: 'intro',
                    order: 0,
                    name: 'Intro',
                    layers: [shape(1, { cx: 9 }), shape(2, { cy: 4 })]
                },
                { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
            ]);
            await t.save(t.branchHead, 'Branch');
            await t.code(t.main, { 'src/a.ts': lines('main', 'b', 'c', 'd'), 'src/m.ts': 'm' });
            await t.code(t.main.at(t.key), {
                'src/a.ts': lines('branch', 'b', 'c', 'd'),
                'src/x.ts': 'x'
            });
            let review: string | undefined;
            const merge = async (choices?: Record<string, 'main' | 'branch'>) =>
                mergeIntoMain(t.deps, {
                    project: t.info,
                    branch: t.key,
                    expected: await t.expected(),
                    actor: 'amira@example.test',
                    choices,
                    review
                });
            const first = await merge().then(
                () => null,
                (e: { review: string }) => e
            );
            review = first?.review;
            expect(review).toHaveLength(64);
            // A choice for only one of them still refuses, listing the other.
            expect(await merge({ 'code:src/a.ts': 'branch' }).catch((e: Error) => e)).toMatchObject(
                {
                    conflicts: [
                        {
                            key: 'slides:wide:intro/layer/1',
                            what: 'Wide, slide “Intro”: the shape layer’s position'
                        }
                    ]
                }
            );
            const merged = await merge({
                'slides:wide:intro/layer/1': 'main',
                'code:src/a.ts': 'branch'
            });
            expect(merged.code).toBe('merge');
            const intro = (await t.commits.findById(t.mainHead))!.content.slides[0]!.layers;
            expect(intro[0]!.config).toMatchObject({ cx: 5 });
            expect(intro[1]!.config).toMatchObject({ cy: 4 });
            const code = await t.main.head();
            expect(await text(t.main, code, 'src/a.ts')).toBe(lines('branch', 'b', 'c', 'd'));
            expect(await text(t.main, code, 'src/m.ts')).toBe('m');
            expect(await text(t.main, code, 'src/x.ts')).toBe('x');
        })
);

for (const side of ['branch', 'main'])
    test.skipIf(!uri)(
        'a saved slide on ' + side + ' during a merge stays in the history',
        async () =>
            withDb(async (db) => {
                const { saveVersion } = await import('./saveVersion');
                const t = await setUp(db);
                await t.code(t.main.at(t.key), { 'src/a.ts': lines('a', 'b', 'c', 'D') });
                const branchRows = [
                    { id: 'intro', order: 0, name: 'Version A', layers: [shape(1), shape(2)] },
                    { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
                ];
                await t.edit(t.branchHead, branchRows);
                await t.save(t.branchHead, 'A');
                let late = '',
                    calls = 0;
                t.deps.build = async () => {
                    if (++calls === 1) {
                        const target = side === 'branch' ? t.branchHead : t.mainHead;
                        const slides = (await t.commits.findById(target))!.content.slides;
                        slides[1]!.name = 'Version B';
                        await t.edit(target, slides);
                        late = (await saveVersion(
                            { ...t.deps, build: async () => [] },
                            {
                                project: t.info,
                                branch: side === 'branch' ? t.key : '',
                                actor: 'other@example.test',
                                message: 'B'
                            }
                        ))!.snapshots[0]!.commitId;
                    }
                    return [];
                };
                expect(
                    await mergeIntoMain(t.deps, {
                        project: t.info,
                        branch: t.key,
                        expected: await t.expected(),
                        actor: 'test@example.test'
                    }).catch((e: unknown) => e)
                ).toMatchObject({ status: 409 });
                expect(late).not.toBe('');
                expect((await t.main.at(t.key).head()).gitHidden).toBeFalsy();
                expect(
                    (await t.commits.findById(side === 'branch' ? t.branchHead : t.mainHead))!
                        .parentId
                ).toBe(late);
            })
    );

test.skipIf(!uri)(
    'a code-only merge checks a program used only by a second format and pairs both snapshots',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const { manifest } = await import('~/lib/workspace');
            const screen =
                "import {defineElement,h} from '@dsi-icl/vizzy-sdk';export default defineElement(()=><div/>)";
            const kept = { 'slides/Intro/screen.tsx': screen, 'slides/Chart/screen.tsx': screen };
            await t.code(t.main, kept);
            const fresh = await createSourceBranch(t.main, await t.main.head(), 'example/code');
            const branch = fresh._id.slice(25);
            const slides = (await t.commits.findById(t.mainHead))!.content.slides;
            slides[0]!.program = { kind: 'slide', name: 'Chart' };
            const second = await t.commits.insert({
                stageId: 'tall',
                projectId: t.info.id,
                parentId: null,
                message: 'HEAD',
                authorEmail: 'test@example.test',
                content: { slides },
                isMutableHead: true,
                isAutoSave: false
            });
            const stage = { id: 'tall', name: 'Tall', headCommitId: second.id };
            t.info.stages.push(stage);
            // oxlint-disable-next-line repo/no-direct-db-collection -- persist the second format in this disposable fixture
            await db.collection('projects').updateOne(
                { _id: new ObjectId(t.info.id) },
                {
                    $set: {
                        stages: t.info.stages.map((s) => ({
                            ...s,
                            headCommitId: new ObjectId(s.headCommitId)
                        }))
                    }
                }
            );
            t.deps.build = async (repo, code) => manifest(await repo.source(code.files)).entries;
            const oldTip = (await t.main.head()).commit;
            const merge = async () =>
                mergeIntoMain(t.deps, {
                    project: t.info,
                    branch,
                    expected: {
                        main: (await t.main.head()).version,
                        branch: (await t.main.at(branch).head()).version
                    },
                    actor: 'test@example.test'
                });
            await t.code(t.main.at(branch), { 'slides/Intro/screen.tsx': screen });
            expect(await merge().catch((error: Error) => error.message)).toContain(
                'Tall: Intro needs slide/Chart'
            );
            expect((await t.main.head()).commit).toBe(oldTip);
            expect((await t.main.at(branch).head()).gitHidden).toBeFalsy();
            await t.code(t.main.at(branch), {
                ...kept,
                'src/added.ts': 'export const added = true'
            });
            const merged = await merge();
            expect(merged.versions.map((v) => v.stage).sort()).toEqual(['tall', 'wide']);
            const row = await t.commits.findById(merged.versions[0]!.id);
            const [version] = await t.deps.versions.findByIds([row!.versionId!]);
            expect(version).toMatchObject({
                build: { status: 'passed' },
                sourceCommit: merged.head!.commit
            });
            expect(version!.snapshots).toHaveLength(2);
        })
);

for (const side of ['main', 'branch'])
    test.skipIf(!uri)('conflict choice expires after a slide-only edit on ' + side, async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const rows = (cx: number) => [
                { id: 'intro', order: 0, name: 'Intro', layers: [shape(1, { cx }), shape(2)] },
                { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
            ];
            await t.edit(t.mainHead, rows(5));
            await t.save(t.mainHead, 'Main');
            await t.edit(t.branchHead, rows(9));
            const request = {
                project: t.info,
                branch: t.key,
                actor: 'editor@example.test',
                expected: await t.expected()
            };
            const declined = await mergeIntoMain(t.deps, request).then(
                () => null,
                (e: { review: string; message: string }) => e
            );
            expect(declined?.message).toContain(
                'Saved a checkpoint on lena/rework. The merge did not complete.'
            );
            expect(declined?.review).toHaveLength(64);
            const target = side === 'main' ? t.mainHead : t.branchHead;
            await t.edit(target, rows(25));
            if (side === 'main') await t.save(target, 'New position');
            expect(await t.expected()).toEqual(request.expected);
            const retry = await mergeIntoMain(t.deps, {
                ...request,
                review: declined!.review,
                choices: { 'slides:wide:intro/layer/1': 'branch' }
            }).catch((e: unknown) => e);
            expect(retry).toMatchObject({ status: 409, conflicts: [] });
            expect(
                (await t.commits.findById(target))!.content.slides[0]!.layers[0]!.config
            ).toMatchObject({ cx: 25 });
            expect((await t.main.at(t.key).head()).gitHidden).toBeFalsy();
        })
    );

test.skipIf(!uri)(
    'a slide-only merge includes every active format, even an untouched one',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const slides = (await t.commits.findById(t.mainHead))!.content.slides;
            const second = await t.commits.insert({
                stageId: 'tall',
                projectId: t.info.id,
                parentId: null,
                message: 'HEAD',
                authorEmail: 't@example.test',
                content: { slides },
                isMutableHead: true,
                isAutoSave: false
            });
            t.info.stages.push({ id: 'tall', name: 'Tall', headCommitId: second.id });
            // oxlint-disable-next-line repo/no-direct-db-collection -- persist the second format in this disposable fixture
            await db.collection('projects').updateOne(
                { _id: new ObjectId(t.info.id) },
                {
                    $set: {
                        stages: t.info.stages.map((s) => ({
                            ...s,
                            headCommitId: new ObjectId(s.headCommitId)
                        }))
                    }
                }
            );
            slides[0]!.name = 'changed';
            await t.edit(t.branchHead, slides);
            const res = await mergeIntoMain(t.deps, {
                project: t.info,
                branch: t.key,
                expected: await t.expected(),
                actor: 'person@example.test'
            });
            const saved = await t.deps.versions.latest(t.info.id, '');
            expect(res.versions.map((v) => v.stage).sort()).toEqual(['tall', 'wide']);
            expect(saved?.snapshots.map((s) => s.stageId).sort()).toEqual(['tall', 'wide']);
            const experiment = await t.deps.versions.latest(t.info.id, t.key);
            expect(experiment?.snapshots.map((s) => s.stageId).sort()).toEqual(['tall', 'wide']);
            const added = await t.deps.commits.findByProjectStage(t.info.id, 'tall');
            const branchSnapshot = added.find(
                (c) => c.id === experiment?.snapshots.find((s) => s.stageId === 'tall')?.commitId
            );
            expect(branchSnapshot?.content.slides).toMatchObject([{ name: 'Slide 1', layers: [] }]);
            expect(branchSnapshot?.parentId).toBeNull();
        })
);

test.skipIf(!uri)('an archived experiment refuses new drafts even with a fresh ref', async () =>
    withDb(async (db) => {
        const { editFile } = await import('./drafts');
        const t = await setUp(db);
        const repo = t.main.at(t.key);
        const original = await repo.head();
        await db.client.withSession((session) =>
            session.withTransaction(() => repo.changeRef(original, { hidden: true }, session))
        );
        const current = await repo.head();
        const failure = await editFile(repo, current, 'src/a.ts', 'export const a=1;').catch(
            (e: unknown) => e
        );
        expect(failure).toMatchObject({
            status: 409,
            message: expect.stringContaining('archived')
        });
        expect(await repo.head()).toEqual(current);
    })
);

test.skipIf(!uri)(
    'a settings conflict is reviewed alongside slides and the exact resolved settings are saved',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const project = t.info.id;
            // oxlint-disable-next-line repo/no-direct-db-collection -- two isolated branch configuration fixtures
            const config = db.collection('config');
            const configure = (projectId: string, schedules: Record<string, number>) =>
                config.insertOne({
                    scope: 'workspace',
                    key: 'workspace.' + projectId,
                    projectId,
                    version: 1,
                    value: { sdk: 1, schedules }
                });
            await configure(project, { Report: 120, Main: 600 });
            await configure(project + ':' + t.key, { Report: 180, Experiment: 300 });
            const input = {
                project: t.info,
                branch: t.key,
                expected: await t.expected(),
                actor: 'test@example.test'
            };
            const review = await mergeIntoMain(t.deps, input).then(
                () => null,
                (e: { review: string; conflicts: { key: string }[] }) => e
            );
            expect(review?.conflicts.map((c) => c.key)).toEqual(['settings:Schedule/Report']);
            expect((await t.main.at(t.key).head()).gitHidden).toBeFalsy();
            const result = await mergeIntoMain(t.deps, {
                ...input,
                review: review!.review,
                choices: { 'settings:Schedule/Report': 'branch' }
            });
            const saved = await t.deps.versions.latest(project, '');
            expect(saved?.parents).toHaveLength(2);
            expect(saved?.configuration).toEqual({
                version: 2,
                value: { sdk: 1, schedules: { Report: 180, Main: 600, Experiment: 300 } }
            });
            expect(await t.deps.versions.configuration(project, '')).toEqual(saved!.configuration!);
            expect(result.versions[0]?.number).toBe(saved!.number!);
        })
);

test.skipIf(!uri)(
    'shared reviews protect simultaneous choices and commit the completed result exactly once (VER-25)',
    async () =>
        withDb(async (db) => {
            const t = await setUp(db);
            const path = 'src/a.ts';
            await t.code(t.main, { [path]: lines('left', 'b', 'c', 'd') });
            await t.code(t.main.at(t.key), { [path]: lines('right', 'b', 'c', 'd') });
            const request = {
                project: t.info,
                branch: t.key,
                expected: await t.expected(),
                actor: 'a@example.test'
            };
            const attempt = () =>
                mergeIntoMain(t.deps, request).then(
                    () => {
                        throw Error('Expected a conflict');
                    },
                    (e: { review: string }) => e.review
                );
            const review = await attempt();
            expect(review).toHaveLength(64);
            expect(await attempt()).toBe(review);
            const get = () => getReview(t.deps.workspace, review, t.info.id, t.key);
            await expect(getReview(t.deps.workspace, review, t.info.id, 'foreign')).rejects.toThrow(
                'unavailable'
            );
            const original = await get();
            const key = 'code:' + path;
            const contenders = await Promise.allSettled(
                ['a', 'b'].map((by) =>
                    t.deps.workspace.client.withSession((session) =>
                        session.withTransaction(() =>
                            shareReview(
                                t.deps.workspace,
                                original,
                                0,
                                by,
                                [{ key, text: by }],
                                session
                            )
                        )
                    )
                )
            );
            expect(contenders.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
            const shared = await get();
            expect(shared.choices).toEqual([{ key, text: shared.by }]);
            const resolve = { ...request, manual: { [key]: 'combined' }, review };
            await expect(mergeIntoMain(t.deps, resolve)).rejects.toThrow('review changed');
            expect((await t.main.at(t.key).head()).gitHidden).toBeFalsy();
            const done = await Promise.allSettled(
                ['a', 'b'].map((actor) =>
                    mergeIntoMain(t.deps, { ...resolve, actor, reviewRevision: 1 })
                )
            );
            expect(done.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
            const result = await get();
            expect(result.state).toBe('merged');
            expect(result.versionId).toBe((await t.deps.versions.latest(t.info.id, ''))?.id);
            expect(await text(t.main, await t.main.head(), path)).toBe('combined');
        })
);
