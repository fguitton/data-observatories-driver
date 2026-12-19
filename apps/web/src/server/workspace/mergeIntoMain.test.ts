import { expect, test } from 'bun:test';

import { CommitsCollection } from '@repo/db/collections';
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
    type MergeDeps
} from './mergeIntoMain';
import { repository, type Head } from './store';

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
    const ws = workspaceCollections<WorkspaceDocuments>(db);
    const project = String(new ObjectId());
    const main = repository(ws, null, project);
    const relayed: CanvasDelta[] = [];
    const build = { fails: '' };
    const deps: MergeDeps = {
        workspace: ws,
        storage: null,
        commits,
        flush: async () => true,
        serialize: (_id, task) => task(),
        relay: (delta) => void relayed.push(delta),
        build: async () => {
            if (build.fails) throw Error(build.fails);
            return [];
        }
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
        return commits.saveHeadSnapshot(head, row.contentRevision ?? 0, {
            projectId: project,
            stageId: 'wide',
            ...(row.workspaceBranch ? { workspaceBranch: row.workspaceBranch } : {}),
            parentId: row.parentId,
            authorEmail: 'editor@example.test',
            message,
            content: row.content,
            isAutoSave: false,
            isMutableHead: false
        });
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
    const v1 = await save(mainHead.id, 'Start');
    await code(main, { 'src/a.ts': lines('a', 'b', 'c', 'd') });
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
            const branchVersion = await t.save(t.branchHead, 'Resize and add');
            await t.code(t.main.at(t.key), { 'src/a.ts': lines('a', 'b', 'c', 'D') });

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

            // Afterwards the branch has nothing main does not.
            const [after] = await branchDivergence(t.deps, t.info, 'wide');
            expect(after!.slides).toMatchObject({ ahead: 0, base: branchVersion });
            expect(after!.code).toEqual({ ahead: 0, behind: 2 });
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
            await t.save(t.mainHead, 'Main');
            await t.edit(t.branchHead, [
                { id: 'intro', order: 0, name: 'Intro', layers: [shape(1, { cx: 9 }), shape(2)] },
                { id: 'map', order: 1, name: 'Map', layers: [shape(1)] }
            ]);
            await t.save(t.branchHead, 'Branch');
            await t.code(t.main, { 'src/a.ts': lines('main', 'b', 'c', 'd') });
            await t.code(t.main.at(t.key), { 'src/a.ts': lines('branch', 'b', 'c', 'd') });
            const head = (await t.commits.findById(t.mainHead))!;
            const code = await t.main.head();
            const attempt = async () =>
                mergeIntoMain(t.deps, {
                    project: t.info,
                    branch: t.key,
                    expected: await t.expected(),
                    actor: 'amira@example.test'
                }).then(
                    () => ({ message: 'merged', conflicts: [] as string[] }),
                    (e: { message: string; conflicts?: string[] }) => e
                );
            const refused = await attempt();
            expect(refused.message).toBe('2 conflicts with main. Nothing changed.');
            expect(refused.conflicts).toEqual([
                'Wide, slide “Intro”: the shape layer’s position',
                'src/a.ts: changed on both sides'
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
            ).toBe(1);
            const head = (await t.commits.findById(t.mainHead))!;
            const version = (await t.commits.findById(head.parentId!))!;
            expect(version).toMatchObject({
                message: 'Saved before starting x',
                isMutableHead: false,
                parentId: t.v1
            });
            expect(version.content.slides).toEqual(edited);
            // Nothing unsaved: nothing more is saved.
            expect(await saveMainSlides(t.deps, t.info, 'Again', 'amira@example.test')).toBe(0);
        })
);
