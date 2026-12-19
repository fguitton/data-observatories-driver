import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { ObjectId } from 'mongodb';

// GAL-63 / AUT-96: the owner's editor saves a draft, never what the displays play; Publish loop
// sends it to Operations, and only an operator's approval (or an operator's own publish) puts it on
// the displays. Against a real database (LIBRARY_TEST_MONGO).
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
        expect(report).toMatch(/ 13 pass/);
        expect(report).toContain(' 0 fail');
        expect(child.exitCode).toBe(0);
    },
    120_000
);

const display = { columns: 4, rows: 2, screenWidth: 1920, screenHeight: 1080 };
/** The facility's other display size. */
const square = { columns: 2, rows: 2, screenWidth: 1920, screenHeight: 1080 };
const owner = { id: 'owner', email: 'owner@example.test', role: 'user' as const };
const operator = { id: 'operator', email: 'operator@example.test', role: 'operator' as const };

let modules: {
    projects: typeof import('../../src/server/projects');
    signage: typeof import('../../src/server/signage');
    runner: typeof import('../../src/server/signageRunner');
    playback: typeof import('../../src/server/signagePlayback');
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
        runner: await import('../../src/server/signageRunner'),
        playback: await import('../../src/server/signagePlayback'),
        db: (await import('@repo/db')).db
    };
    const now = new Date();
    // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
    await modules.db.collection('walls').insertMany(
        [
            { wallId: 'lobby', name: 'Lobby', layoutTemplate: display },
            { wallId: 'foyer', name: 'Foyer', layoutTemplate: square }
        ].map((wall) => ({ ...wall, createdAt: now, updatedAt: now, _version: 2 }))
    );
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

type Loop = Awaited<ReturnType<typeof import('../../src/server/signage').getSignageSlideshow>>;
type Actor = typeof owner | typeof operator;
const entry = (slideId: string) => ({ id: crypto.randomUUID(), projectId, slideId });
const content = (
    slideIds: string[],
    defaultGapDurationMs = 0,
    gapMode: 'hold' | 'blank' = 'hold'
): Loop['draft'] => ({
    layout: display,
    entries: slideIds.map(entry),
    defaultDisplayDurationMs: 10_000,
    defaultGapDurationMs,
    gapMode
});
const newLoop = () =>
    modules.signage.createSignageSlideshow(owner, {
        name: 'Open evening',
        layout: display,
        defaultDisplayDurationMs: 10_000,
        defaultGapDurationMs: 0,
        gapMode: 'hold'
    });
const save = (loop: Loop, draft: Loop['draft'], actor: Actor = owner) =>
    modules.signage.saveSignageDraft(actor, loop.id, {
        name: loop.name,
        draft,
        collaborators: loop.collaborators,
        expectedUpdatedAt: loop.updatedAt
    });
const publish = (loop: Loop, actor: Actor = owner) =>
    modules.signage.publishSignageLoop(actor, loop.id, {
        updatedAt: loop.updatedAt,
        liveRevision: loop.liveRevision
    });
const approve = (loop: Loop, actor: Actor = operator) =>
    modules.signage.approveSignageLoop(actor, {
        id: loop.id,
        reviewId: loop.review!.id,
        expectedLiveRevision: loop.liveRevision
    });
const failure = (work: Promise<unknown>) =>
    work.then(
        () => 'saved',
        (error: Error) => error.message
    );
const audits = (action: string, resourceId: string) =>
    // oxlint-disable-next-line repo/no-direct-db-collection -- Reads the disposable database.
    modules.db.collection('audits').find({ action, resourceId }).toArray();

describe('a loop has a draft and a published state', () => {
    run('saving writes the draft and leaves what the displays play', async () => {
        const loop = await newLoop();
        const saved = await save(loop, content(['one', 'two'], 2_000, 'blank'));
        expect(saved.draft.entries.map((e) => e.slideId)).toEqual(['one', 'two']);
        expect(saved).toMatchObject({ entries: [], defaultGapDurationMs: 0, gapMode: 'hold' });
        expect(saved.liveRevision).toBe(loop.liveRevision);
        expect(saved.review).toBeNull();
    });

    run('an owner’s Publish loop waits for Operations; an operator approves it', async () => {
        const loop = await newLoop();
        expect(await failure(publish(loop))).toBe('Add a slide to publish.');
        const draft = content(['one']);
        const saved = await save(loop, draft);
        const waiting = await publish(saved);
        expect(waiting.review).toMatchObject({ content: draft, requestedBy: owner.email });
        // The displays play on unchanged, and the editor saves on against the same version.
        expect(waiting.entries).toEqual([]);
        expect(waiting.updatedAt).toBe(saved.updatedAt);
        expect(waiting.liveRevision).toBe(saved.liveRevision);
        expect(await audits('SIGNAGE_SLIDESHOW_PUBLISHED', loop.id)).toMatchObject([
            { actorId: owner.email, changes: { outcome: 'waiting' } }
        ]);

        expect(await failure(approve(waiting, owner))).toBe('Only Operations can approve a loop.');
        const approved = await approve(waiting);
        expect(approved.entries).toEqual(draft.entries);
        expect(approved.review).toBeNull();
        expect(approved.liveRevision).toBeGreaterThan(saved.liveRevision);
        // The same request cannot be approved twice.
        expect(await failure(approve(waiting))).toBe(
            'The owner changed or withdrew this request. Reload to see it.'
        );
    });

    run('an operator’s Publish loop plays at once and is recorded', async () => {
        const loop = await newLoop();
        const draft = content(['one', 'two']);
        const saved = await save(loop, draft, operator);
        const published = await publish(saved, operator);
        expect(published.review).toBeNull();
        expect(published.entries).toEqual(draft.entries);
        expect(published.liveRevision).toBeGreaterThan(saved.liveRevision);
        expect(await audits('SIGNAGE_SLIDESHOW_PUBLISHED', loop.id)).toMatchObject([
            { actorId: operator.email, changes: { entries: 2, outcome: 'playing' } }
        ]);
    });

    run('a pause set in the draft plays only once approved', async () => {
        const loop = await newLoop();
        const draft = content(['one'], 2_000, 'blank');
        draft.entries[0]!.gapDurationMs = 5_000;
        const waiting = await publish(await save(loop, draft));
        expect(waiting).toMatchObject({ entries: [], defaultGapDurationMs: 0, gapMode: 'hold' });
        const approved = await approve(waiting);
        expect(approved).toMatchObject({
            entries: [{ gapDurationMs: 5_000 }],
            defaultGapDurationMs: 2_000,
            gapMode: 'blank'
        });
    });

    run(
        'an approval while the owner edits neither refuses their next save nor moves the player',
        async () => {
            const loop = await newLoop();
            const first = await save(loop, content(['one', 'two']));
            const approved = await approve(await publish(first));
            // The player is on the second slide of what plays.
            const checkpoint = {
                config: approved.liveRevision,
                entryId: approved.entries[1]!.id,
                index: 1,
                phase: 'display' as const,
                current: { projectId, commitId: 'release', slideId: 'two' },
                deadline: new Date(Date.now() + 60_000)
            };
            // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
            await modules.db.collection('signageSlideshows').updateOne(
                { _id: new ObjectId(loop.id) },
                {
                    $set: {
                        enabled: true,
                        targetWallIds: ['atrium'], // Not the Lobby: the overlap test has it to itself.
                        planner: {
                            owner: 'gateway',
                            epoch: 1,
                            now: new Date(),
                            until: new Date(Date.now() + 60_000),
                            playback: checkpoint
                        }
                    }
                }
            );

            // The editor still holds the draft version of its own last save.
            const second = await save(first, {
                ...first.draft,
                entries: first.draft.entries.slice(1)
            });
            expect(second.draft.entries.map((e) => e.slideId)).toEqual(['two']);
            expect(second.liveRevision).toBe(approved.liveRevision);
            expect(await modules.runner.getSignageRuntimeStatus(second)).toMatchObject({
                state: 'running',
                currentEntryId: checkpoint.entryId
            });
            // The planner keeps its place: nothing it plays changed.
            expect(
                await modules.playback.advance(second, checkpoint, Date.now(), () => {
                    throw Error('Nothing should resolve');
                })
            ).toEqual(checkpoint);
        }
    );

    run('Operations declines; the draft stays and the owner sees why', async () => {
        const loop = await newLoop();
        const draft = content(['one']);
        const waiting = await publish(await save(loop, draft));
        const decline = (actor: Actor, reason?: string) =>
            modules.signage.declineSignageLoop(actor, {
                id: loop.id,
                reviewId: waiting.review!.id,
                reason
            });
        expect(await failure(decline(owner))).toBe('Only Operations can decline a loop.');
        const declined = await decline(operator, '  Use the evening slides  ');
        expect(declined.review).toBeNull();
        expect(declined.entries).toEqual([]);
        expect(declined.draft).toEqual(draft);
        expect(declined.declined).toMatchObject({
            requestedBy: owner.email,
            declinedBy: operator.email,
            reason: 'Use the evening slides'
        });
        expect(await audits('SIGNAGE_SLIDESHOW_DECLINED', loop.id)).toMatchObject([
            { actorId: operator.email, changes: { reason: 'Use the evening slides' } }
        ]);
        // Publishing again sends a new request and clears the answer.
        const again = await publish(declined);
        expect(again.declined).toBeNull();
        expect(again.review?.id).not.toBe(waiting.review!.id);
    });

    run('a publish from an older copy of the loop is refused', async () => {
        const loop = await newLoop();
        await save(loop, content(['one']));
        expect(await failure(publish(loop))).toBe(
            'Someone else changed this loop. Reload to see their changes.'
        );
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
            defaultGapDurationMs: 1_500,
            gapMode: 'blank',
            entries,
            targetWallIds: [],
            enabled: false,
            createdBy: owner.email,
            collaborators: [],
            deletedAt: null,
            createdAt: 1,
            updatedAt: 7,
            _version: 1
        });
        const loop = await modules.signage.getSignageSlideshow(owner, _id.toHexString());
        expect(loop).toMatchObject({
            entries,
            draft: {
                layout: display,
                entries,
                defaultDisplayDurationMs: 10_000,
                defaultGapDurationMs: 1_500,
                gapMode: 'blank'
            },
            review: null,
            declined: null,
            // The planner's place, kept against the old version, stays valid.
            liveRevision: 7
        });
    });

    run('the owner sees other loops set on the same displays (GAL-65)', async () => {
        const welcome = await newLoop();
        const evening = await newLoop();
        const place = (loop: Loop, name: string) =>
            modules.signage.updateSignageSlideshow(operator, loop.id, {
                ...loop,
                name,
                targetWallIds: ['lobby'],
                expectedUpdatedAt: loop.updatedAt,
                expectedLiveRevision: loop.liveRevision
            });
        expect(await modules.signage.listSignageLoopPlacement(owner, evening.id)).toEqual({
            displays: [],
            overlaps: []
        });
        await place(welcome, 'Welcome');
        await place(evening, 'Open evening');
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

    run('an operator’s slide time plays only through Publish loop, and is recorded', async () => {
        const loop = await newLoop();
        const playing = await approve(await publish(await save(loop, content(['one']))));
        const saved = await save(
            playing,
            { ...playing.draft, defaultDisplayDurationMs: 30_000 },
            operator
        );
        // Saved as a draft: the displays still show each slide for 10 s.
        expect(saved.defaultDisplayDurationMs).toBe(10_000);
        expect(saved.liveRevision).toBe(playing.liveRevision);
        const published = await publish(saved, operator);
        expect(published.defaultDisplayDurationMs).toBe(30_000);
        expect(published.liveRevision).toBeGreaterThan(saved.liveRevision);
        expect(
            (await audits('SIGNAGE_SLIDESHOW_PUBLISHED', loop.id)).map((row) => [
                row.actorId,
                row.changes.outcome
            ])
        ).toEqual([
            [owner.email, 'waiting'],
            [operator.email, 'playing']
        ]);
    });

    run('a display size set in the draft plays only once approved', async () => {
        const playing = await approve(await publish(await save(await newLoop(), content(['one']))));
        const saved = await save(playing, { ...playing.draft, layout: square });
        expect(saved.draft.layout).toEqual(square);
        // Saved as a draft: the displays keep the size they play, and the player keeps its place.
        expect(saved.layout).toEqual(display);
        expect(saved.liveRevision).toBe(playing.liveRevision);
        const waiting = await publish(saved);
        expect(waiting.review?.content.layout).toEqual(square);
        expect(waiting.layout).toEqual(display);
        const approved = await approve(waiting);
        expect(approved.layout).toEqual(square);
        expect(approved.liveRevision).toBeGreaterThan(saved.liveRevision);
        // Only the facility's displays: a size of one's own is refused.
        expect(
            await failure(save(approved, { ...approved.draft, layout: { ...square, columns: 3 } }))
        ).toBe('Choose one of the facility’s displays.');
    });

    run(
        'an operator who neither owns nor shares a loop changes its size and slide time',
        async () => {
            const loop = await newLoop();
            const playing = await approve(await publish(await save(loop, content(['one']))));
            expect(playing.createdBy).toBe(owner.email);
            expect(playing.collaborators).toEqual([]);
            const saved = await save(
                playing,
                { ...playing.draft, layout: square, defaultDisplayDurationMs: 20_000 },
                operator
            );
            expect(saved).toMatchObject({ layout: display, defaultDisplayDurationMs: 10_000 });
            const published = await publish(saved, operator);
            expect(published).toMatchObject({
                layout: square,
                defaultDisplayDurationMs: 20_000,
                review: null
            });
            expect(published.liveRevision).toBeGreaterThan(saved.liveRevision);
            expect(await audits('SIGNAGE_SLIDESHOW_PUBLISHED', loop.id)).toMatchObject([
                { actorId: owner.email, changes: { outcome: 'waiting' } },
                { actorId: operator.email, changes: { entries: 1, outcome: 'playing' } }
            ]);
        }
    );

    run('only Publish loop and approval change what plays', async () => {
        // Every write the signage API offers; a new one must join this list and this test.
        const writes = Object.keys(modules.signage)
            .filter((name) =>
                /^(create|save|publish|approve|decline|update|delete|decide)/.test(name)
            )
            .sort();
        expect(writes).toEqual([
            'approveSignageLoop',
            'createSignageSlideshow',
            'decideSignageTakeover',
            'declineSignageLoop',
            'deleteSignageSlideshow',
            'publishSignageLoop',
            'saveSignageDraft',
            'updateSignageSlideshow'
        ]);
        const loop = await approve(await publish(await save(await newLoop(), content(['one']))));
        const plays = (shown: Loop) => ({
            layout: shown.layout,
            entries: shown.entries,
            defaultDisplayDurationMs: shown.defaultDisplayDurationMs,
            defaultGapDurationMs: shown.defaultGapDurationMs,
            gapMode: shown.gapMode
        });
        // What plays, offered to the other writes as if they took it.
        const smuggled = {
            layout: square,
            entries: [entry('other')],
            defaultDisplayDurationMs: 30_000,
            defaultGapDurationMs: 4_000,
            gapMode: 'blank'
        };
        const settings = await modules.signage.updateSignageSlideshow(operator, loop.id, {
            ...loop,
            ...smuggled,
            expectedUpdatedAt: loop.updatedAt,
            expectedLiveRevision: loop.liveRevision
        } as never);
        expect(plays(settings)).toEqual(plays(loop));
        const drafted = await modules.signage.saveSignageDraft(owner, loop.id, {
            ...smuggled,
            name: loop.name,
            draft: loop.draft,
            collaborators: [],
            expectedUpdatedAt: settings.updatedAt
        } as never);
        expect(plays(drafted)).toEqual(plays(loop));
        const waiting = await publish(
            await save(drafted, { ...drafted.draft, defaultDisplayDurationMs: 20_000 })
        );
        const declined = await modules.signage.declineSignageLoop(operator, {
            ...smuggled,
            id: loop.id,
            reviewId: waiting.review!.id
        } as never);
        expect(plays(declined)).toEqual(plays(loop));
    });
});
