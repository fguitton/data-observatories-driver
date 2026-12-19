import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { ObjectId } from 'mongodb';

// GAL-63 / AUT-96: the owner's editor saves a draft, never what the displays play; Publish loop
// sends it to Operations, and only an operator's approval puts it on the displays. Against a real
// database (LIBRARY_TEST_MONGO).
const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');
// The server modules bind to the database when first imported, and other files in a whole run
// import them without one, so these tests run in their own process (as displayLayoutEntryPoints).
const isolated = Bun.argv.includes(import.meta.path);
const run = test.skipIf(!uri || !isolated);
test.skipIf(!uri || isolated)(
    'signage publishing keeps to its draft and approval (in their own process)',
    () => {
        const child = Bun.spawnSync(
            [process.execPath, 'test', '--conditions=production', import.meta.path],
            { stderr: 'pipe' }
        );
        const report = child.stderr.toString();
        expect(report).toMatch(/ 5 pass/);
        expect(report).toContain(' 0 fail');
        expect(child.exitCode).toBe(0);
    },
    120_000
);

const display = { columns: 4, rows: 2, screenWidth: 1920, screenHeight: 1080 };
const owner = { id: 'owner', email: 'owner@example.test', role: 'user' as const };
const operator = { id: 'operator', email: 'operator@example.test', role: 'operator' as const };

let modules: {
    projects: typeof import('../../src/server/projects');
    signage: typeof import('../../src/server/signage');
    db: (typeof import('@repo/db'))['db'];
};
let projectId = '';

beforeAll(async () => {
    if (!uri || !isolated) return;
    const url = new URL(uri);
    url.pathname = '/signage_publishing_' + crypto.randomUUID().replaceAll('-', '');
    process.env.SERVER_DATABASE_URL = url.toString();
    modules = {
        projects: await import('../../src/server/projects'),
        signage: await import('../../src/server/signage'),
        db: (await import('@repo/db')).db
    };
    const now = new Date();
    // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
    await modules.db.collection('walls').insertOne({
        wallId: 'lobby',
        name: 'Lobby',
        layoutTemplate: display,
        createdAt: now,
        updatedAt: now,
        _version: 2
    });
    projectId = (
        await modules.projects.createProject(
            { name: 'Ocean heat', layout: display, collaborators: [], tags: [] } as never,
            owner.email
        )
    ).id;
});

afterAll(async () => {
    if (!uri || !isolated) return;
    await modules.db.dropDatabase();
});

const entry = (slideId: string) => ({ id: crypto.randomUUID(), projectId, slideId });
const newLoop = () =>
    modules.signage.createSignageSlideshow(owner, {
        name: 'Open evening',
        layout: display,
        defaultDisplayDurationMs: 10_000,
        defaultGapDurationMs: 0,
        gapMode: 'hold'
    });
const failure = (work: Promise<unknown>) =>
    work.then(
        () => 'saved',
        (error: Error) => error.message
    );

describe('a loop has a draft and a published state', () => {
    run('saving writes the draft and leaves what the displays play', async () => {
        const loop = await newLoop();
        const saved = await modules.signage.saveSignageDraft(owner, loop.id, {
            name: 'Open evening',
            draft: [entry('one'), entry('two')],
            collaborators: [],
            expectedUpdatedAt: loop.updatedAt
        });
        expect(saved.draft.map((e) => e.slideId)).toEqual(['one', 'two']);
        expect(saved.entries).toEqual([]);
        expect(saved.review).toBeNull();
    });

    run('Publish loop waits for Operations; only an operator puts it on the displays', async () => {
        const loop = await newLoop();
        expect(
            await failure(modules.signage.publishSignageLoop(owner, loop.id, loop.updatedAt))
        ).toBe('Add a slide to publish.');
        const draft = [entry('one')];
        const saved = await modules.signage.saveSignageDraft(owner, loop.id, {
            name: loop.name,
            draft,
            collaborators: [],
            expectedUpdatedAt: loop.updatedAt
        });
        const waiting = await modules.signage.publishSignageLoop(owner, loop.id, saved.updatedAt);
        expect(waiting.review).toMatchObject({ entries: draft, requestedBy: owner.email });
        // The displays play on unchanged, and the editor saves on against the same version.
        expect(waiting.entries).toEqual([]);
        expect(waiting.updatedAt).toBe(saved.updatedAt);

        const reviewId = waiting.review!.id;
        expect(
            await failure(modules.signage.approveSignageLoop(owner, { id: loop.id, reviewId }))
        ).toBe('Only Operations can approve a loop.');
        const approved = await modules.signage.approveSignageLoop(operator, {
            id: loop.id,
            reviewId
        });
        expect(approved.entries).toEqual(draft);
        expect(approved.review).toBeNull();
        expect(approved.updatedAt).toBeGreaterThan(saved.updatedAt);
        // The same request cannot be approved twice.
        expect(
            await failure(modules.signage.approveSignageLoop(operator, { id: loop.id, reviewId }))
        ).toBe('The owner changed this loop again. Reload to see it.');
    });

    run('a publish from an older copy of the loop is refused', async () => {
        const loop = await newLoop();
        await modules.signage.saveSignageDraft(owner, loop.id, {
            name: loop.name,
            draft: [entry('one')],
            collaborators: [],
            expectedUpdatedAt: loop.updatedAt
        });
        expect(
            await failure(modules.signage.publishSignageLoop(owner, loop.id, loop.updatedAt))
        ).toBe('Someone else changed this loop. Reload to see their changes.');
    });

    run('a loop saved before drafts plays on, with what it plays as its draft', async () => {
        const entries = [entry('one')];
        const _id = new ObjectId();
        // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
        await modules.db.collection('signageSlideshows').insertOne({
            _id,
            name: 'Welcome',
            layout: display,
            defaultDisplayDurationMs: 10_000,
            defaultGapDurationMs: 0,
            gapMode: 'hold',
            entries,
            targetWallIds: [],
            enabled: false,
            createdBy: owner.email,
            collaborators: [],
            deletedAt: null,
            createdAt: 1,
            updatedAt: 1,
            _version: 1
        });
        const loop = await modules.signage.getSignageSlideshow(owner, _id.toHexString());
        expect(loop).toMatchObject({ entries, draft: entries, review: null });
    });

    run('the owner sees other loops set on the same displays (GAL-65)', async () => {
        const welcome = await newLoop();
        const evening = await newLoop();
        const place = (loop: typeof welcome, targetWallIds: string[]) =>
            modules.signage.updateSignageSlideshow(operator, loop.id, {
                ...loop,
                name: loop === welcome ? 'Welcome' : 'Open evening',
                targetWallIds,
                expectedUpdatedAt: loop.updatedAt
            });
        expect(await modules.signage.listSignageLoopPlacement(owner, evening.id)).toEqual({
            displays: [],
            overlaps: []
        });
        await place(welcome, ['lobby']);
        await place(evening, ['lobby']);
        expect(await modules.signage.listSignageLoopPlacement(owner, evening.id)).toEqual({
            displays: [{ wallId: 'lobby', name: 'Lobby' }],
            overlaps: [{ wallId: 'lobby', loopName: 'Welcome' }]
        });
        // A deleted loop no longer overlaps.
        await modules.signage.deleteSignageSlideshow(owner, welcome.id);
        expect(
            (await modules.signage.listSignageLoopPlacement(owner, evening.id)).overlaps
        ).toEqual([]);
    });
});
