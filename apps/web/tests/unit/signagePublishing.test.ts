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
        expect(report).toMatch(/ 21 pass/);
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
    schedule: typeof import('../../src/lib/signageSchedule');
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
        db: (await import('@repo/db')).db,
        schedule: await import('../../src/lib/signageSchedule')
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
    gapMode,
    schedule: []
});
/** A time on some displays, every day unless the dates say otherwise (GAL-64). */
const time = (
    wallIds: string[],
    more: Partial<Loop['schedule'][number]> = {}
): Loop['schedule'][number] => ({
    id: crypto.randomUUID(),
    wallIds,
    days: [0, 1, 2, 3, 4, 5, 6],
    fromMinute: 0,
    toMinute: 1440,
    firstDate: null,
    lastDate: null,
    timeZone: 'Europe/London',
    ...more
});
const schedule = (loop: Loop, times: Loop['schedule'], actor: Actor = operator) =>
    modules.signage.saveSignageSchedule(actor, loop.id, {
        schedule: times,
        expectedLiveRevision: loop.liveRevision
    });
const newLoop = (name = 'Open evening') =>
    modules.signage.createSignageSlideshow(owner, {
        name,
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
                        // Not the Lobby or the Foyer: the schedule tests have them to themselves.
                        schedule: [time(['atrium'])],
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
            targetWallIds: ['lobby'],
            enabled: false,
            createdBy: owner.email,
            collaborators: [],
            deletedAt: null,
            createdAt: 1,
            updatedAt: 7,
            _version: 1
        });
        const loop = await modules.signage.getSignageSlideshow(owner, _id.toHexString());
        // Its displays play it all day, every day, as they did (GAL-64).
        const always = [
            {
                id: 'always',
                wallIds: ['lobby'],
                days: [0, 1, 2, 3, 4, 5, 6],
                fromMinute: 0,
                toMinute: 1440,
                firstDate: null,
                lastDate: null,
                timeZone: 'Europe/London'
            }
        ];
        expect(loop).not.toHaveProperty('targetWallIds');
        expect(loop).toMatchObject({
            entries,
            schedule: always,
            draft: {
                layout: display,
                entries,
                defaultDisplayDurationMs: 10_000,
                defaultGapDurationMs: 1_500,
                gapMode: 'blank',
                schedule: always
            },
            review: null,
            declined: null,
            // The planner's place, kept against the old version, stays valid.
            liveRevision: 7
        });
    });

    run('a request waiting from before schedules was asked against what plays then', async () => {
        const _id = new ObjectId();
        const draft = { ...content(['one']), schedule: undefined };
        // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
        await modules.db.collection('signageSlideshows').insertOne({
            _id,
            name: 'Asked',
            ...draft,
            entries: [],
            draft,
            review: { id: 'asked', content: draft, requestedBy: owner.email, requestedAt: 5 },
            declined: null,
            liveRevision: 11,
            targetWallIds: [],
            enabled: false,
            createdBy: owner.email,
            collaborators: [],
            deletedAt: null,
            createdAt: 1,
            updatedAt: 7,
            _version: 2
        });
        const loop = await modules.signage.getSignageSlideshow(owner, _id.toHexString());
        expect(loop.review).toMatchObject({ id: 'asked', liveRevision: 11 });
        expect((await approve(loop)).entries).toMatchObject([{ slideId: 'one' }]);
    });

    run(
        'an operator’s schedule plays at once, follows the owner’s draft and is recorded (GAL-64)',
        async () => {
            const loop = await approve(
                await publish(await save(await newLoop(), content(['one'])))
            );
            const lobby = time(['lobby'], {
                fromMinute: 7 * 60,
                toMinute: 19 * 60,
                days: [0, 1, 2, 3, 4]
            });
            expect(await failure(schedule(loop, [lobby], owner))).toBe(
                'Only Operations can schedule a loop. Publish the loop to ask them.'
            );
            expect(await failure(schedule(loop, [time(['nowhere'])]))).toBe(
                'One of the chosen displays no longer exists.'
            );
            expect(await failure(schedule(loop, [time(['lobby'], { timeZone: 'UTC' })]))).toBe(
                'Times are in Europe/London time.'
            );
            const scheduled = await schedule(loop, [lobby]);
            // What plays where and when, at once.
            expect(scheduled.schedule).toEqual([lobby]);
            expect(scheduled.liveRevision).toBeGreaterThan(loop.liveRevision);
            expect(scheduled.review).toBeNull();
            // The owner asked for no other times, so their draft follows: publishing undoes nothing.
            expect(scheduled.draft.schedule).toEqual(scheduled.schedule);
            expect(scheduled.updatedAt).toBeGreaterThan(loop.updatedAt);
            expect(await audits('SIGNAGE_SCHEDULE_UPDATED', loop.id)).toMatchObject([
                {
                    actorId: operator.email,
                    changes: { schedule: ['Lobby: Monday to Friday, 07:00–19:00'] }
                }
            ]);
            const later = await schedule(scheduled, [{ ...lobby, toMinute: 20 * 60 }]);
            // A draft that asked for other times keeps them.
            const asked = await save(later, { ...later.draft, schedule: [time(['foyer'])] });
            const again = await schedule(asked, []);
            expect(again.schedule).toEqual([]);
            expect(again.draft.schedule).toMatchObject([{ wallIds: ['foyer'] }]);
        }
    );

    run('an owner’s times wait for Operations to approve them with the loop (GAL-64)', async () => {
        const loop = await newLoop();
        const asked = time(['lobby'], { fromMinute: 17 * 60, toMinute: 21 * 60 + 30 });
        const waiting = await publish(await save(loop, { ...content(['one']), schedule: [asked] }));
        expect(waiting.review?.content.schedule).toEqual([asked]);
        expect(waiting.schedule).toEqual([]);
        expect(waiting.liveRevision).toBe(loop.liveRevision);
        expect(await audits('SIGNAGE_SLIDESHOW_PUBLISHED', loop.id)).toMatchObject([
            { changes: { outcome: 'waiting', schedule: ['Lobby: Every day, 17:00–21:30'] } }
        ]);
        const approved = await approve(waiting);
        expect(approved.schedule).toEqual([asked]);
    });

    run(
        'the planner sees every display and the other loops’ times, and their overlaps (GAL-65)',
        async () => {
            const welcome = await approve(
                await publish(await save(await newLoop(), content(['one'])))
            );
            const evening = await newLoop();
            await modules.signage.updateSignageSlideshow(operator, welcome.id, {
                ...welcome,
                name: 'Welcome',
                enabled: true,
                expectedUpdatedAt: welcome.updatedAt,
                expectedLiveRevision: welcome.liveRevision
            });
            const playing = await schedule(
                await modules.signage.getSignageSlideshow(operator, welcome.id),
                [time(['foyer'], { fromMinute: 7 * 60, toMinute: 19 * 60, days: [0, 1, 2, 3, 4] })]
            );
            const asked = await save(evening, {
                ...content(['two']),
                schedule: [time(['foyer'], { days: [3], fromMinute: 17 * 60, toMinute: 21 * 60 })]
            });
            const planning = await modules.signage.listSignageScheduling(owner, asked.id);
            expect(planning.walls.map((wall) => wall.name)).toEqual(['Foyer', 'Lobby']);
            const others = planning.loops.filter((other) => other.id === playing.id);
            expect(others).toMatchObject([{ name: 'Welcome', enabled: true }]);
            const overlaps = modules.schedule.scheduleOverlaps(
                { id: asked.id, schedule: asked.draft.schedule },
                planning.loops,
                Date.now()
            );
            expect(
                overlaps
                    .filter((o) => o.loopId === playing.id)
                    .map(modules.schedule.describeOverlap)
            ).toEqual(['Thursday, 17:00–19:00']);
            // A deleted or stopped loop no longer meets it.
            await modules.signage.updateSignageSlideshow(operator, welcome.id, {
                ...playing,
                enabled: false,
                expectedUpdatedAt: playing.updatedAt,
                expectedLiveRevision: playing.liveRevision
            });
            expect(
                (await modules.signage.listSignageScheduling(owner, asked.id)).loops.some(
                    (other) => other.id === welcome.id
                )
            ).toBe(false);
        }
    );

    run(
        'the runner plays a loop on the displays and at the times its schedule gives (GAL-64)',
        async () => {
            // A release of the project, so the loop has a slide it can play.
            // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
            const projects = modules.db.collection('projects');
            const stored = await projects.findOne({ _id: new ObjectId(projectId) });
            const stageId: string = stored!.stages[0].id;
            const slideId = 'released';
            const release = new ObjectId();
            // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
            await modules.db.collection('commits').insertOne({
                _id: release,
                _version: 3,
                projectId,
                stageId,
                content: { slides: [{ id: slideId, name: 'Released', order: 0, layers: [] }] },
                createdAt: Date.now(),
                updatedAt: Date.now()
            });
            await projects.updateOne(
                { _id: new ObjectId(projectId) },
                { $set: { 'stages.0.publishedCommitId': release.toHexString() } }
            );
            const loop = await publish(
                await save(await newLoop(), content([slideId]), operator),
                operator
            );
            const on = await modules.signage.updateSignageSlideshow(operator, loop.id, {
                ...loop,
                enabled: true,
                expectedUpdatedAt: loop.updatedAt,
                expectedLiveRevision: loop.liveRevision
            });
            const today = modules.schedule.localDate(Date.now(), 'Europe/London');
            const tomorrow = modules.schedule.addDays(today, 1);
            const yesterday = modules.schedule.addDays(today, -1);
            const wall = (wallId: string) =>
                // oxlint-disable-next-line repo/no-direct-db-collection -- Reads the disposable database.
                modules.db.collection('walls').findOne({ wallId });
            // Now on the Lobby; on the Foyer only from tomorrow.
            const now = await schedule(on, [
                time(['lobby']),
                time(['foyer'], { firstDate: tomorrow })
            ]);
            await modules.runner.reconcileSignageRuntimes();
            expect(await wall('lobby')).toMatchObject({
                boundSource: 'signage',
                boundSlideId: slideId
            });
            expect((await wall('foyer'))?.boundSource ?? null).toBeNull();
            expect(await modules.runner.getSignageRuntimeStatus(now)).toMatchObject({
                state: 'running',
                walls: [
                    { wallId: 'lobby', scheduled: true },
                    { wallId: 'foyer', scheduled: false }
                ]
            });
            // Its time on the Lobby ended yesterday: nothing is scheduled there, so it goes blank.
            await schedule(now, [time(['lobby'], { lastDate: yesterday })]);
            await modules.runner.reconcileSignageRuntimes();
            expect((await wall('lobby'))?.boundSource ?? null).toBeNull();
            await modules.signage.deleteSignageSlideshow(operator, loop.id);
        }
    );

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
            'saveSignageSchedule',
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

    /** More of the facility's displays, for tests that need displays to themselves. */
    const addWalls = (...walls: Array<{ wallId: string; name: string }>) =>
        // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
        modules.db.collection('walls').insertMany(
            walls.map((wall) => ({
                ...wall,
                layoutTemplate: display,
                createdAt: new Date(),
                updatedAt: new Date(),
                _version: 2
            }))
        );
    const turn = (loop: Loop, enabled: boolean) =>
        modules.signage.updateSignageSlideshow(operator, loop.id, {
            ...loop,
            enabled,
            expectedUpdatedAt: loop.updatedAt,
            expectedLiveRevision: loop.liveRevision
        });
    const read = (loop: Loop) => modules.signage.getSignageSlideshow(operator, loop.id);

    run(
        'times that overlap another loop’s on a display are refused, naming it (GAL-65)',
        async () => {
            await addWalls({ wallId: 'hall', name: 'Hall' });
            const weekdays = time(['hall'], {
                days: [0, 1, 2, 3, 4],
                fromMinute: 7 * 60,
                toMinute: 19 * 60
            });
            const welcome = await turn(
                await schedule(
                    await publish(await save(await newLoop('Welcome'), content(['one'])), operator),
                    [weekdays]
                ),
                true
            );
            const evening = await approve(
                await publish(await save(await newLoop(), content(['two'])))
            );
            const thursday = (fromMinute: number, days = [3]) =>
                time(['hall'], { days, fromMinute, toMinute: 21 * 60 + 30 });
            const refusal =
                'Welcome plays on Hall at the same time: Thursday, 17:00–19:00. Choose other times.';
            // An operator's schedule.
            expect(await failure(schedule(evening, [thursday(17 * 60)]))).toBe(refusal);
            const touching = await schedule(evening, [thursday(19 * 60)]);
            expect(touching.schedule).toEqual(
                [thursday(19 * 60)].map((t) => ({ ...t, id: touching.schedule[0]!.id }))
            );
            // An owner's Publish loop.
            expect(
                await failure(
                    publish(
                        await save(touching, { ...touching.draft, schedule: [thursday(17 * 60)] })
                    )
                )
            ).toBe(refusal);
            // An approval, when the other loop took the time after the owner asked.
            const asked = await read(evening);
            const waiting = await publish(
                await save(asked, { ...asked.draft, schedule: [thursday(19 * 60, [3, 4])] })
            );
            await schedule(await read(welcome), [{ ...weekdays, toMinute: 20 * 60 }]);
            expect(await failure(approve(waiting))).toBe(
                'Welcome plays on Hall at the same time: Thursday and Friday, 19:00–20:00. Choose other times.'
            );
            // Starting a loop whose times another loop now plays.
            expect(await failure(turn(await read(evening), true))).toBe(
                'Welcome plays on Hall at the same time: Thursday, 19:00–20:00. Choose other times.'
            );
            expect((await read(evening)).enabled).toBe(false);
            await turn(await read(welcome), false);
        }
    );

    run(
        'an approval of a request asked before what plays changed is refused as out of date',
        async () => {
            const loop = await approve(
                await publish(await save(await newLoop(), content(['one'])))
            );
            const asked = { ...content(['one', 'two']), schedule: [time(['hall'], { days: [6] })] };
            const waiting = await publish(await save(loop, asked));
            expect(waiting.review?.liveRevision).toBe(waiting.liveRevision);
            // Operations change its schedule meanwhile; the request is left as it was asked.
            const moved = await schedule(waiting, [time(['hall'], { days: [5] })]);
            expect(moved.review).toEqual(waiting.review);
            expect(await failure(approve(moved))).toBe('Changed since this was asked. Ask again.');
            expect((await read(loop)).entries).toEqual(loop.entries);
            // The owner asks again on top of the change, and that request can be approved.
            const again = await publish(await read(loop));
            expect(again.review?.liveRevision).toBe(moved.liveRevision);
            expect((await approve(again)).schedule).toEqual(asked.schedule);
        }
    );

    run('owners and editors see only the loops on the displays their loops play on', async () => {
        await addWalls({ wallId: 'cafe', name: 'Café' }, { wallId: 'bar', name: 'Bar' });
        const mine = await schedule(await newLoop('Mine'), [time(['cafe'], { days: [0] })]);
        const operators = (name: string) =>
            modules.signage.createSignageSlideshow(operator, {
                name,
                layout: display,
                defaultDisplayDurationMs: 10_000,
                defaultGapDurationMs: 0,
                gapMode: 'hold'
            });
        const both = await turn(
            await schedule(await operators('Both'), [time(['cafe', 'bar'], { days: [1] })]),
            true
        );
        const elsewhere = await turn(
            await schedule(await operators('Elsewhere'), [time(['bar'], { days: [2] })]),
            true
        );
        const seen = (actor: Actor) =>
            modules.signage
                .listSignageScheduling(actor, mine.id)
                .then(({ loops }) =>
                    loops
                        .filter((l) => [both.id, elsewhere.id].includes(l.id))
                        .map((l) => [l.name, l.schedule.flatMap((t) => t.wallIds)])
                );
        // The owner sees the Café's loops, and of them only their Café times.
        expect(await seen(owner)).toEqual([['Both', ['cafe']]]);
        // Operations see every display's.
        expect(await seen(operator)).toEqual([
            ['Both', ['cafe', 'bar']],
            ['Elsewhere', ['bar']]
        ]);
        await turn(await read(both), false);
        await turn(await read(elsewhere), false);
    });

    run(
        'between its times a display is ordinary; a presentation started then keeps it (GAL-64)',
        async () => {
            await addWalls({ wallId: 'annex', name: 'Annex' });
            const { isWallTargetedBySignage } = await import('../../src/server/bus/bus.binding');
            const admin = await import('../../src/server/admin');
            const today = modules.schedule.localDate(Date.now(), 'Europe/London');
            const loop = await turn(
                await schedule(
                    await publish(await save(await newLoop(), content(['released'])), operator),
                    [time(['annex'], { firstDate: modules.schedule.addDays(today, 1) })]
                ),
                true
            );
            // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
            const walls = modules.db.collection('walls');
            let revision = 0;
            const present = () =>
                walls.updateOne(
                    { wallId: 'annex' },
                    {
                        $set: {
                            boundSource: 'live',
                            boundProjectId: projectId,
                            boundCommitId: 'release',
                            boundSlideId: 'one',
                            boundByEmail: owner.email,
                            bindingRevision: ++revision
                        }
                    }
                );
            // Nothing scheduled now: Studio and the Gallery take it with no operator, and an
            // operator can stop a presentation there.
            expect(await isWallTargetedBySignage('annex')).toBe(false);
            await present();
            await admin.adminStopPresentation(operator, { wallId: 'annex', revision, via: 'wall' });
            expect((await walls.findOne({ wallId: 'annex' }))?.boundSource ?? null).toBeNull();

            // A presentation started in the gap keeps the display when the loop's time starts.
            await present();
            revision = (await walls.findOne({ wallId: 'annex' }))!.bindingRevision;
            const now = await schedule(await read(loop), [time(['annex'])]);
            expect(await isWallTargetedBySignage('annex')).toBe(true);
            await modules.runner.reconcileSignageRuntimes();
            expect(await walls.findOne({ wallId: 'annex' })).toMatchObject({ boundSource: 'live' });
            expect(await modules.runner.getSignageRuntimeStatus(now)).toMatchObject({
                walls: [{ wallId: 'annex', scheduled: true, suppressed: true }]
            });
            // When it ends, the loop starts.
            await walls.updateOne({ wallId: 'annex' }, { $set: { boundSource: null } });
            await modules.runner.reconcileSignageRuntimes();
            expect(await walls.findOne({ wallId: 'annex' })).toMatchObject({
                boundSource: 'signage',
                boundSlideId: 'released'
            });
            await modules.signage.deleteSignageSlideshow(operator, loop.id);
        }
    );
});
