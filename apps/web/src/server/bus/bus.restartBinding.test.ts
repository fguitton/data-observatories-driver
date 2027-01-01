import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';

import { installationVersion } from '@repo/db/installation';
import { ObjectId } from 'mongodb';

// A binding outlives the gateway that made it: MongoDB holds it, not memory. Against a real
// database (LIBRARY_TEST_MONGO), like the other database tests.
const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');
// The bus binds to the database when it is first imported. In a run of the whole suite another
// file has imported it without one, so these tests run in their own process, where they are first.
const isolated = process.env.VIZZY_RESTART_BINDING_PROCESS === '1';
const run = test.skipIf(!uri || !isolated);
test.skipIf(!uri || isolated)(
    'bindings after a restart (in their own process)',
    () => {
        const child = Bun.spawnSync(
            [process.execPath, 'test', '--conditions=production', import.meta.path],
            { env: { ...process.env, VIZZY_RESTART_BINDING_PROCESS: '1' }, stderr: 'pipe' }
        );
        const report = child.stderr.toString();
        expect(report).toMatch(/ [1-9]\d* pass/);
        expect(report).toContain(' 0 fail');
        expect(child.exitCode).toBe(0);
    },
    120_000
);

const projectId = new ObjectId();
const commitId = new ObjectId();
const layout = { columns: 2, rows: 1, screenWidth: 1920, screenHeight: 1080 };

let modules: {
    binding: typeof import('./bus.binding');
    state: typeof import('~/lib/busState.state');
    collections: typeof import('~/server/collections');
    db: (typeof import('@repo/db'))['db'];
};

/** What a restart does to this gateway: nothing about the wall survives in memory. */
function restartGateway(wallId: string) {
    const { state } = modules;
    state.wallBindings.delete(wallId);
    state.wallBindingSources.delete(wallId);
    state.wallRevisions.delete(wallId);
}

beforeAll(async () => {
    if (!uri || !isolated) return;
    const url = new URL(uri);
    url.pathname = '/restart_binding_' + crypto.randomUUID().replaceAll('-', '');
    process.env.SERVER_DATABASE_URL = url.toString();
    modules = {
        binding: await import('./bus.binding'),
        state: await import('~/lib/busState.state'),
        collections: await import('~/server/collections'),
        db: (await import('@repo/db')).db
    };
    const { db } = modules;
    const now = new Date();
    // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
    await db.collection('projects').insertOne({
        _id: projectId,
        name: 'Restart',
        visibility: 'public',
        collaborators: [],
        defaultStageId: 'main',
        stages: [
            {
                id: 'main',
                name: 'Main',
                order: 0,
                layout,
                headCommitId: commitId,
                publishedCommitId: commitId
            }
        ],
        createdBy: 'owner@example.test',
        createdAt: now,
        updatedAt: now,
        _version: 2
    });
    // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
    await db.collection('commits').insertOne({
        _id: commitId,
        projectId,
        stageId: 'main',
        parentId: null,
        message: 'head',
        content: { slides: [{ id: 'one', order: 0, name: 'One', layers: [] }] },
        isAutoSave: false,
        isMutableHead: true,
        createdAt: now,
        _version: 3
    });
});

afterAll(async () => {
    if (!uri || !isolated) return;
    await modules.db.dropDatabase();
});

async function wall(wallId: string) {
    await modules.db.collection('walls').insertOne({
        wallId,
        name: wallId,
        allowLivePreview: true,
        layoutTemplate: layout,
        createdAt: new Date(),
        updatedAt: new Date(),
        _version: 2
    });
}

const stored = (wallId: string) => modules.collections.dbCol.walls.findByWallId(wallId);

run('a Gallery ends a presentation bound before the gateway restarted', async () => {
    const { binding, state } = modules;
    const wallId = 'restart-gallery';
    await wall(wallId);
    const bound = await binding.performLiveBind(
        wallId,
        projectId.toHexString(),
        commitId.toHexString(),
        'one',
        'gallery'
    );
    expect(bound.ok).toBe(true);
    expect((await stored(wallId))?.boundSource).toBe('gallery');

    restartGateway(wallId);
    expect(await binding.releaseWallBinding(wallId)).toBe(true);
    expect(await stored(wallId)).toMatchObject({ boundSource: null, boundProjectId: null });
    expect(state.wallBindings.has(wallId)).toBe(false);

    // Memory ahead of the database (a gateway that outlived its history) does not stick either.
    expect(
        (
            await binding.performLiveBind(
                wallId,
                projectId.toHexString(),
                commitId.toHexString(),
                'one',
                'gallery'
            )
        ).ok
    ).toBe(true);
    state.wallRevisions.set(wallId, 99);
    expect(await binding.releaseWallBinding(wallId)).toBe(true);
    expect((await stored(wallId))?.boundSource).toBeNull();
});

run(
    'a live session whose editors left before the restart is released after the grace',
    async () => {
        const { binding, collections } = modules;
        const wallId = 'restart-live';
        await wall(wallId);
        // Bound by the previous process; its editors are gone and so is its release timer.
        expect(
            await collections.dbCol.walls.changeBinding(wallId, 0, {
                projectId: projectId.toHexString(),
                commitId: commitId.toHexString(),
                slideId: 'one',
                source: 'live',
                boundByEmail: 'editor@example.test'
            })
        ).toBe(true);
        restartGateway(wallId);

        await binding.loadWallBindings();
        expect((await stored(wallId))?.boundSource).toBe('live');
        await Bun.sleep(binding.LIVE_VACANCY_GRACE_MS + 1_000);
        expect((await stored(wallId))?.boundSource).toBeNull();
    },
    15_000
);

run(
    'a vacated live session waits for unknown peer presence, then is released',
    async () => {
        const { binding, collections } = modules;
        const { clusterSlot } = await import('~/server/cluster/access');
        const { processSlots } = await import('~/server/processSlot');
        const wallId = 'vacancy-unknown';
        await wall(wallId);
        expect(
            await collections.dbCol.walls.changeBinding(wallId, 0, {
                projectId: projectId.toHexString(),
                commitId: commitId.toHexString(),
                slideId: 'one',
                source: 'live',
                boundByEmail: 'editor@example.test'
            })
        ).toBe(true);
        let presence: { walls: []; editors: string[]; galleries: string[] }[] | null = null;
        processSlots[clusterSlot] = {
            current: {
                remotePresence: () => presence,
                wallReports: () => ({ reports: [], complete: presence !== null }),
                relay: () => undefined
            } as never,
            stop: async () => {}
        };
        try {
            await binding.refreshBinding(wallId);
            const revision = modules.state.wallRevisions.get(wallId)!;
            // A peer has not reported: nothing is released.
            binding.releaseIfVacant(wallId, revision);
            await Bun.sleep(binding.vacancyRetryDelay(0) + 300);
            expect((await stored(wallId))?.boundSource).toBe('live');
            // The peer reports no editor of the session: the retry releases it.
            presence = [{ walls: [], editors: [], galleries: [] }];
            await Bun.sleep(binding.vacancyRetryDelay(1) + 500);
            expect((await stored(wallId))?.boundSource).toBeNull();
        } finally {
            delete processSlots[clusterSlot];
        }
    },
    15_000
);

// #18 b: the queue survives a restart; a yes is carried out where the requester waits.
run('an operator answering a request whose gateway is gone is told it has ended', async () => {
    const { collections } = modules;
    const { decideSignageTakeover, TAKEOVER_ENDED_MESSAGE } = await import('~/server/signage');
    const takeover = await import('./bus.takeover');
    process.__SIGNAGE_TAKEOVER_DECIDED__ = (decision) =>
        takeover.decideTakeover({ ...decision, approver: 'operator' });
    const operator = { id: 'op', email: 'operator@example.test', role: 'operator' } as never;
    const wallId = 'takeover-restart';
    await wall(wallId);
    try {
        // Opened before this gateway restarted: no gateway can show the requester's slides.
        await collections.dbCol.walls.openTakeoverRequest(
            wallId,
            {
                requestId: 'lost',
                approver: 'operator',
                source: 'live',
                revision: 0,
                requesterEmail: 'editor@example.test',
                requesterName: 'Editor',
                projectId: projectId.toHexString(),
                commitId: commitId.toHexString(),
                slideId: 'one',
                loopName: null,
                relaunch: null,
                requestedAt: Date.now(),
                expiresAt: Date.now() + 60_000,
                requester: { gateway: 'previous-boot', peer: 'previous-peer' },
                outcome: null
            },
            null
        );
        await expect(
            decideSignageTakeover(operator, { wallId, requestId: 'lost', allow: true })
        ).rejects.toThrow(TAKEOVER_ENDED_MESSAGE);
        expect(await collections.dbCol.walls.listTakeoverRequests(Date.now())).toEqual([]);

        // Asked here: the answer lands, once.
        await takeover.askOperators(
            'requester',
            {
                requestId: 'held',
                wallId,
                projectId: projectId.toHexString(),
                commitId: commitId.toHexString(),
                slideId: 'one',
                revision: 0,
                source: 'live',
                grant: async () => ({ ok: false, error: 'bind_failed' })
            },
            'Editor'
        );
        expect(
            await decideSignageTakeover(operator, { wallId, requestId: 'held', allow: false })
        ).toEqual({ ok: true });
        await expect(
            decideSignageTakeover(operator, { wallId, requestId: 'held', allow: true })
        ).rejects.toThrow('This request was withdrawn or has expired');
    } finally {
        delete process.__SIGNAGE_TAKEOVER_DECIDED__;
    }
});

// #18: every binding read goes through the database; a Gallery joining after a restart is one.
run('a Gallery joining after a restart sees the presentation still on its wall', async () => {
    const { binding } = modules;
    const wallId = 'restart-snapshot';
    await wall(wallId);
    expect(
        (
            await binding.performLiveBind(
                wallId,
                projectId.toHexString(),
                commitId.toHexString(),
                'one',
                'gallery'
            )
        ).ok
    ).toBe(true);
    restartGateway(wallId);
    const sent: { type: string; walls?: { wallId: string; bound: boolean }[] }[] = [];
    const peer = { id: 'joining', send: (raw: string) => sent.push(JSON.parse(raw)) };
    await binding.sendGalleryStateSnapshot(peer as never, wallId);
    const state = sent.find((m) => m.type === 'gallery_state');
    expect(state?.walls).toContainEqual(expect.objectContaining({ wallId, bound: true }));
});

// Decisions 12 and 37: the wall's format is open to every Gallery on it, a signed-out visitor's
// included, so the feed shows only projects made for this wall. Binding stays gated.
run('a signed-out Gallery hears its wall’s format', async () => {
    const { binding } = modules;
    const wallId = 'format-for-visitors';
    await wall(wallId);
    const sent: { type: string; layout?: unknown }[] = [];
    const peer = { id: 'visitor', send: (raw: string) => sent.push(JSON.parse(raw)) };
    await binding.sendGalleryStateSnapshot(peer as never, wallId);
    expect(sent.find((m) => m.type === 'gallery_state')?.layout).toEqual(layout);
});

run('a held flag stays with its binding and clears when the binding changes', async () => {
    const { collections } = modules;
    const walls = collections.dbCol.walls;
    const wallId = 'held-flag';
    await wall(wallId);
    const bind = (revision: number) =>
        walls.changeBinding(wallId, revision, {
            projectId: projectId.toHexString(),
            commitId: commitId.toHexString(),
            slideId: 'one',
            source: 'live'
        });
    expect(await bind(0)).toBe(true);
    // An older binding's check cannot flag the current one.
    await walls.markPresenceUnknown(wallId, 0, 5);
    expect((await walls.findByWallId(wallId))?.presenceUnknownSince ?? null).toBeNull();
    await walls.markPresenceUnknown(wallId, 1, 5);
    expect((await walls.findByWallId(wallId))?.presenceUnknownSince).toBe(5);
    await walls.clearPresenceUnknown(wallId, 1);
    expect((await walls.findByWallId(wallId))?.presenceUnknownSince).toBeNull();
    await walls.markPresenceUnknown(wallId, 1, 6);
    expect(await walls.changeBinding(wallId, 1, null)).toBe(true);
    expect((await walls.findByWallId(wallId))?.presenceUnknownSince).toBeNull();
});

// AUT-47: Stop live gives the display back to the Gallery presentation the live session replaced,
// while its release is still published; otherwise the display is cleared.
run('Stop live gives back the Gallery presentation it replaced', async () => {
    const { binding, db, state } = modules;
    const wallId = 'give-back';
    await wall(wallId);
    const project = projectId.toHexString();
    const commit = commitId.toHexString();
    const goLive = async () => {
        const revision = (await stored(wallId))?.bindingRevision ?? 0;
        expect(
            (await binding.performLiveBind(wallId, project, commit, 'one', 'live', false, revision))
                .ok
        ).toBe(true);
    };
    expect((await binding.performLiveBind(wallId, project, commit, 'one', 'gallery')).ok).toBe(
        true
    );
    await goLive();
    // The author moves on in the same session: what it replaced is kept.
    await goLive();
    expect(await stored(wallId)).toMatchObject({
        boundSource: 'live',
        previousBinding: { projectId: project, commitId: commit, slideId: 'one', source: 'gallery' }
    });
    expect(await binding.releaseWallBinding(wallId, { giveBack: true })).toBe(true);
    expect(await stored(wallId)).toMatchObject({
        boundSource: 'gallery',
        boundProjectId: project,
        boundSlideId: 'one',
        previousBinding: null
    });
    expect(state.wallBindingSources.get(wallId)).toBe('gallery');

    // A Gallery's End clears the display; it gives nothing back.
    await goLive();
    expect(await binding.releaseWallBinding(wallId)).toBe(true);
    expect((await stored(wallId))?.boundSource).toBeNull();

    // A release published since is not given back: the display is cleared.
    expect((await binding.performLiveBind(wallId, project, commit, 'one', 'gallery')).ok).toBe(
        true
    );
    await goLive();
    // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
    const projects = db.collection('projects');
    await projects.updateOne(
        { _id: projectId },
        { $set: { 'stages.0.publishedCommitId': new ObjectId() } }
    );
    try {
        expect(await binding.releaseWallBinding(wallId, { giveBack: true })).toBe(true);
        expect((await stored(wallId))?.boundSource).toBeNull();
        expect(state.wallBindings.has(wallId)).toBe(false);
    } finally {
        await projects.updateOne(
            { _id: projectId },
            { $set: { 'stages.0.publishedCommitId': commitId } }
        );
    }
});

/** Binds the wall live for one person over what it shows now, as a granted request does. */
async function goLiveAs(wallId: string, email: string) {
    const { binding } = modules;
    const revision = (await stored(wallId))?.bindingRevision ?? 0;
    const bound = await binding.performLiveBind(
        wallId,
        projectId.toHexString(),
        commitId.toHexString(),
        'one',
        'live',
        false,
        revision,
        email
    );
    expect(bound.ok).toBe(true);
}

/** The wall once the release has landed in the database and in this gateway's memory. */
async function settled(wallId: string, source: string | null) {
    const landed = async () =>
        (await stored(wallId))?.boundSource === source &&
        (modules.state.wallBindingSources.get(wallId) ?? null) === source;
    for (let i = 0; i < 50 && !(await landed()); i++) await Bun.sleep(20);
    return stored(wallId);
}

// AUT-47: the author leaving ends the live session like Stop live does. The display goes back to
// the Gallery presentation it showed before; one that showed nothing is cleared.
run('an editor leaving gives the display back to what it showed before', async () => {
    const { binding, state } = modules;
    const presented = 'leave-presented';
    const idle = 'leave-idle';
    await wall(presented);
    await wall(idle);
    const project = projectId.toHexString();
    expect(
        (
            await binding.performLiveBind(
                presented,
                project,
                commitId.toHexString(),
                'one',
                'gallery'
            )
        ).ok
    ).toBe(true);
    for (const wallId of [presented, idle]) {
        await goLiveAs(wallId, 'author@example.test');
        binding.releaseIfVacant(wallId, state.wallRevisions.get(wallId)!);
    }
    expect(await settled(presented, 'gallery')).toMatchObject({
        boundSource: 'gallery',
        boundProjectId: project,
        boundSlideId: 'one',
        previousBinding: null
    });
    expect(state.wallBindingSources.get(presented)).toBe('gallery');
    expect(await settled(idle, null)).toMatchObject({ boundSource: null, boundProjectId: null });
    expect(state.wallBindings.has(idle)).toBe(false);
});

// AUT-47: a live session handed to another person keeps what the room had before it started, so
// their Stop live returns there, never to the first person's draft.
run('a live session handed to another person gives back what the room had before', async () => {
    const { binding, state } = modules;
    const wallId = 'handover';
    await wall(wallId);
    const project = projectId.toHexString();
    const commit = commitId.toHexString();
    expect((await binding.performLiveBind(wallId, project, commit, 'one', 'gallery')).ok).toBe(
        true
    );
    await goLiveAs(wallId, 'first@example.test');
    await goLiveAs(wallId, 'second@example.test');
    const gallery = { projectId: project, commitId: commit, slideId: 'one', source: 'gallery' };
    expect(await stored(wallId)).toMatchObject({ boundSource: 'live', previousBinding: gallery });
    expect(
        await modules.collections.dbCol.walls.liveOwner(wallId, state.wallRevisions.get(wallId)!)
    ).toBe('second@example.test');
    expect(await binding.releaseWallBinding(wallId, { giveBack: true })).toBe(true);
    expect(await stored(wallId)).toMatchObject({
        boundSource: 'gallery',
        boundProjectId: project,
        boundSlideId: 'one'
    });
});

// GAL-60: Switch now restarts a Gallery presentation at slide 1 on its newer release, as a new
// launch, and goes the way of every route to a busy display: the room is asked while its Gallery
// is there (GAL-47, decision 5).
run('Switch now relaunches a presentation on its newer release, asking the room', async () => {
    const { binding, db, state } = modules;
    const { relaunchWall, earlierReleases } = await import('~/server/workspace/relaunch');
    const takeover = await import('./bus.takeover');
    const wallId = 'relaunch';
    await wall(wallId);
    const project = new ObjectId();
    const [older, newer] = [new ObjectId(), new ObjectId()];
    const now = new Date();
    // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
    await db.collection('commits').insertMany(
        [older, newer].map((_id, i) => ({
            _id,
            projectId: project,
            stageId: 'main',
            parentId: null,
            message: 'release',
            releaseNumber: 7 + i,
            content: {
                slides: [
                    { id: 'second', order: 1, name: 'Second', layers: [] },
                    { id: 'first', order: 0, name: 'First', layers: [] }
                ]
            },
            isAutoSave: false,
            isMutableHead: false,
            createdAt: now,
            _version: 3
        }))
    );
    const publish = (commit: ObjectId) =>
        // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
        db.collection('projects').updateOne(
            { _id: project },
            {
                $set: {
                    name: 'Relaunch',
                    visibility: 'public',
                    collaborators: [],
                    defaultStageId: 'main',
                    stages: [
                        {
                            id: 'main',
                            name: 'Main',
                            order: 0,
                            layout,
                            headCommitId: newer,
                            publishedCommitId: commit
                        }
                    ],
                    createdBy: 'owner@example.test',
                    createdAt: now,
                    updatedAt: now,
                    _version: 2
                }
            },
            { upsert: true }
        );
    await publish(older);
    const id = project.toHexString();
    const present = () =>
        binding.performLiveBind(wallId, id, older.toHexString(), 'second', 'gallery');
    expect((await present()).ok).toBe(true);
    expect(await earlierReleases(id)).toEqual([]);
    await publish(newer);
    const [listed] = await earlierReleases(id);
    expect(listed).toMatchObject({ wallId, from: 7, to: 8, slide: 2, slides: 2 });
    const request = { wall: wallId, revision: listed.revision, commit: newer.toHexString() };
    const refusal = (relaunch: Promise<unknown>) =>
        relaunch.then(
            () => null,
            (error: Error) => error.message
        );
    const requester = { email: 'publisher@example.test' };

    // The room's Gallery is there: it is asked, and nothing changes until it hands over.
    const sent: { type: string; requestId?: string; relaunch?: unknown }[] = [];
    const gallery = {
        peer: { id: 'room', send: (raw: string) => sent.push(JSON.parse(raw)) },
        meta: { specimen: 'gallery', wallId }
    };
    state.galleriesByWallId.set(wallId, new Set([gallery as never]));
    try {
        const kept = relaunchWall(id, request, requester);
        await Bun.sleep(200);
        const prompt = sent.find((m) => m.type === 'bind_override_requested');
        expect(prompt?.relaunch).toEqual({ from: 7, to: 8 });
        expect((await stored(wallId))?.boundCommitId).toBe(older.toHexString());
        await takeover.decideTakeover({
            wallId,
            requestId: prompt!.requestId!,
            allow: false,
            approver: 'room'
        });
        expect(await refusal(kept)).toBe('The room kept the display. Nothing changed.');
        expect((await stored(wallId))?.boundCommitId).toBe(older.toHexString());

        const launch = (await stored(wallId))?.launchId;
        const handed = relaunchWall(id, request, requester);
        await Bun.sleep(200);
        const again = sent.filter((m) => m.type === 'bind_override_requested').at(-1);
        await takeover.decideTakeover({
            wallId,
            requestId: again!.requestId!,
            allow: true,
            approver: 'room'
        });
        expect(await handed).toEqual({ relaunched: true });
        const relaunched = await stored(wallId);
        expect(relaunched).toMatchObject({
            boundSource: 'gallery',
            boundCommitId: newer.toHexString(),
            boundSlideId: 'first'
        });
        expect(relaunched?.launchId).not.toBe(launch);
    } finally {
        state.galleriesByWallId.delete(wallId);
        state.galleryLeftAt.delete(wallId);
    }
    expect(await earlierReleases(id)).toEqual([]);

    // With no Gallery in the room it switches at once.
    await publish(older);
    expect((await present()).ok).toBe(true);
    await publish(newer);
    const [unattended] = await earlierReleases(id);
    expect(
        await relaunchWall(
            id,
            { wall: wallId, revision: unattended.revision, commit: newer.toHexString() },
            requester
        )
    ).toEqual({ relaunched: true });
    expect((await stored(wallId))?.boundCommitId).toBe(newer.toHexString());
    // A request read before a change is refused, and nothing changes.
    expect(await refusal(relaunchWall(id, request, requester))).toBe(
        'Someone else changed what this display shows. Try again.'
    );
});

// Decision 121: unpublishing a format closes it in the Gallery. A presentation of it that the
// Gallery started ends; an author's live presentation and other projects are left alone, and
// publishing another release disturbs nothing (decision 43).
run('unpublishing ends the Gallery’s presentations of that format, and nothing else', async () => {
    const { collections, db } = modules;
    const { publishCommit } = await import('~/server/projects');
    const walls = collections.dbCol.walls;
    const project = new ObjectId();
    const [first, second] = [new ObjectId(), new ObjectId()];
    const [firstVersion, secondVersion] = [new ObjectId(), new ObjectId()];
    const now = new Date();
    // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
    await db.collection('vizzyInstallation').updateOne(
        { _id: 'studio' as never },
        {
            $set: {
                version: installationVersion,
                target: installationVersion,
                phase: 'ready',
                updatedAt: now
            }
        },
        { upsert: true }
    );
    // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
    await db.collection('versions').insertMany(
        [
            [firstVersion, first],
            [secondVersion, second]
        ].map(([_id, commit]) => ({
            _id,
            projectId: project.toHexString(),
            branch: '',
            kind: 'save',
            git: false,
            message: 'saved',
            authorEmail: 'owner@example.test',
            snapshots: [{ stageId: 'main', commitId: commit.toHexString() }],
            sourceCommit: null,
            build: { status: 'passed' },
            createdAt: Date.now(),
            _version: 1
        }))
    );
    // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
    await db.collection('commits').insertMany(
        [
            [first, firstVersion],
            [second, secondVersion]
        ].map(([_id, version]) => ({
            _id,
            projectId: project,
            stageId: 'main',
            parentId: null,
            message: 'saved',
            versionId: version.toHexString(),
            content: { slides: [{ id: 'one', order: 0, name: 'One', layers: [] }] },
            isAutoSave: false,
            isMutableHead: false,
            createdAt: now,
            _version: 3
        }))
    );
    // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
    await db.collection('projects').insertOne({
        _id: project,
        name: 'Withdrawn',
        visibility: 'public',
        collaborators: [],
        defaultStageId: 'main',
        stages: [
            {
                id: 'main',
                name: 'Main',
                order: 0,
                layout,
                headCommitId: null,
                publishedCommitId: first
            }
        ],
        createdBy: 'owner@example.test',
        createdAt: now,
        updatedAt: now,
        _version: 2
    });
    const showing = async (
        wallId: string,
        boundProject: ObjectId,
        commit: ObjectId,
        source: 'gallery' | 'live'
    ) => {
        await wall(wallId);
        expect(
            await walls.changeBinding(wallId, 0, {
                projectId: boundProject.toHexString(),
                commitId: commit.toHexString(),
                slideId: 'one',
                source,
                ...(source === 'live' ? { boundByEmail: 'author@example.test' } : {})
            })
        ).toBe(true);
    };
    const parallel = new ObjectId();
    // oxlint-disable-next-line repo/no-direct-db-collection -- Another format in this project.
    await db.collection('commits').insertOne({
        _id: parallel,
        projectId: project,
        stageId: 'other',
        parentId: null,
        message: 'Other format',
        content: { slides: [{ id: 'one', order: 0, name: 'One', layers: [] }] },
        isMutableHead: false,
        isAutoSave: false,
        createdAt: now,
        _version: 3
    });
    await showing('withdrawn-format', project, parallel, 'gallery');
    await showing('withdrawn-gallery', project, first, 'gallery');
    await showing('withdrawn-live', project, first, 'live');
    await showing('withdrawn-other', projectId, commitId, 'gallery');
    const sources = async () =>
        Promise.all(
            ['withdrawn-gallery', 'withdrawn-live', 'withdrawn-other'].map(
                async (wallId) => (await stored(wallId))?.boundSource ?? null
            )
        );

    // A newer release as the default: what is showing keeps going.
    const id = project.toHexString();
    const email = 'owner@example.test';
    expect(
        await publishCommit(id, 'main', second.toHexString(), email, undefined, first.toHexString())
    ).toEqual({ changed: true, now: second.toHexString(), before: first.toHexString() });
    expect(await sources()).toEqual(['gallery', 'live', 'gallery']);

    expect(
        await publishCommit(id, 'main', second.toHexString(), email, undefined, first.toHexString())
    ).toEqual({ changed: false });

    // Interrupt the withdrawal after the binding write. Neither pointer nor binding can escape.
    const activity = spyOn(collections.dbCol.audits, 'insertLog').mockRejectedValueOnce(
        new Error('interrupted stop')
    );
    try {
        await expect(
            publishCommit(id, 'main', null, email, undefined, second.toHexString())
        ).rejects.toThrow('interrupted stop');
    } finally {
        activity.mockRestore();
    }
    expect(await sources()).toEqual(['gallery', 'live', 'gallery']);
    expect((await collections.dbCol.projects.findById(id))?.stages[0]?.publishedCommitId).toBe(
        second.toHexString()
    );
    // Unpublished: only the Gallery's presentation of this project ends, and Activity says so.
    expect(await publishCommit(id, 'main', null, email, undefined, second.toHexString())).toEqual({
        changed: true,
        now: null,
        before: second.toHexString()
    });
    expect(await sources()).toEqual([null, 'live', 'gallery']);
    const stopped = await collections.dbCol.audits.find({
        action: 'WALL_PRESENTATION_STOPPED',
        resourceId: 'withdrawn-gallery'
    });
    expect(stopped).toEqual([
        expect.objectContaining({
            actorId: email,
            projectId: id,
            changes: expect.objectContaining({ cause: 'unpublished', source: 'gallery' })
        })
    ]);

    // Delayed requests for a withdrawn release cannot bind after cleanup.
    expect(
        await modules.binding.performLiveBind(
            'withdrawn-gallery',
            id,
            second.toHexString(),
            'one',
            'gallery'
        )
    ).toMatchObject({ ok: false });
    expect(await sources()).toEqual([null, 'live', 'gallery']);
    expect((await stored('withdrawn-format'))?.boundSource).toBe('gallery');
    // Archiving the project closes it in the Gallery too, whichever format was presented.
    const { archiveProject } = await import('~/server/projects');
    const revision = (await stored('withdrawn-gallery'))?.bindingRevision ?? 0;
    expect(
        await walls.changeBinding('withdrawn-gallery', revision, {
            projectId: id,
            commitId: second.toHexString(),
            slideId: 'one',
            source: 'gallery'
        })
    ).toBe(true);
    await archiveProject(id, email);
    expect((await stored('withdrawn-format'))?.boundSource).toBeNull();
    expect(await sources()).toEqual([null, 'live', 'gallery']);
});

run(
    'a stale Gallery cannot end a replacement and a late join sees the launch after restart',
    async () => {
        const { binding } = modules;
        const wallId = 'gallery-fence';
        await wall(wallId);
        const bind = (revision: number) =>
            binding.performLiveBind(
                wallId,
                projectId.toHexString(),
                commitId.toHexString(),
                'one',
                'gallery',
                false,
                revision
            );
        const races = await Promise.all([bind(0), bind(0)]);
        expect(races.filter((b) => b.ok)).toHaveLength(1);
        const first = await stored(wallId);
        expect(first?.room?.current?.startedBy).toEqual({ kind: 'device', displayName: 'Gallery' });
        expect((await bind(1)).ok).toBe(true);
        const next = await stored(wallId);
        expect(next?.launchId).not.toBe(first?.launchId);
        expect(next?.room?.previous?.launchId).toBe(first!.launchId!);
        restartGateway(wallId);
        expect(
            await binding.releaseWallBinding(wallId, {
                expectedRevision: 1,
                launchId: first!.launchId!,
                galleryOnly: true
            })
        ).toBe(false);
        expect(await binding.releaseWallBinding(wallId, { expectedRevision: 1 })).toBe(false);
        expect((await stored(wallId))?.launchId).toBe(next?.launchId);
        expect(
            await binding.releaseWallBinding(wallId, {
                expectedRevision: 2,
                launchId: next!.launchId!,
                galleryOnly: true,
                cause: 'gallery'
            })
        ).toBe(true);
        expect((await stored(wallId))?.room).toMatchObject({
            cause: 'gallery',
            current: null,
            previous: { launchId: next!.launchId }
        });
    }
);

run(
    'session history never exposes private Studio owner addresses on Gallery reconnect',
    async () => {
        const { binding } = modules;
        const wallId = 'studio-actor';
        await wall(wallId);
        expect(
            (
                await binding.performLiveBind(
                    wallId,
                    projectId.toHexString(),
                    commitId.toHexString(),
                    'one',
                    'live',
                    false,
                    0,
                    'owner@example.test',
                    'studio-live',
                    'owner@example.test'
                )
            ).ok
        ).toBe(true);
        restartGateway(wallId);
        const sent: string[] = [];
        await binding.sendGalleryStateSnapshot(
            { id: 'joining', send: (raw: string) => sent.push(raw) } as never,
            wallId
        );
        expect(sent.join('')).not.toContain('owner@example.test');
        expect(sent.join('')).toContain('"displayName":"Studio"');
        expect(await binding.releaseWallBinding(wallId, { galleryOnly: true })).toBe(false);
        expect(await binding.releaseWallBinding(wallId, { liveOnly: true })).toBe(true);
    }
);

run(
    'signage can resume after an approved Gallery ends, but never displaces the room while held',
    async () => {
        const { binding, db, collections } = modules;
        const wallId = 'signage-return';
        const project = projectId.toHexString(),
            commit = commitId.toHexString();
        await wall(wallId);
        const advance = (blank = false) =>
            db.client.withSession((session) =>
                session.withTransaction(() =>
                    collections.dbCol.walls.publishSignage(
                        [wallId],
                        blank ? null : { projectId: project, commitId: commit, slideId: 'one' },
                        session
                    )
                )
            );
        expect(await advance()).toBe(1);
        expect(await advance()).toBe(0);
        const loop = await stored(wallId);
        expect(loop?.room?.cause).toBe('signage');
        expect(
            (
                await modules.collections.dbCol.walls.navigationLog(wallId, loop!.launchId!, commit)
            ).at(-1)?.launchId
        ).toBe(loop!.launchId!);
        expect(
            (
                await binding.performLiveBind(
                    wallId,
                    project,
                    commit,
                    'one',
                    'gallery',
                    true,
                    loop!.bindingRevision
                )
            ).ok
        ).toBe(true);
        expect(await advance()).toBe(0);
        const held = await stored(wallId);
        expect(held?.room?.previous?.source).toBe('signage');
        expect(
            await binding.releaseWallBinding(wallId, {
                launchId: held!.launchId!,
                galleryOnly: true,
                cause: 'gallery'
            })
        ).toBe(true);
        expect(await advance()).toBe(1);
        expect(await advance(true)).toBe(1);
        expect((await stored(wallId))?.room).toMatchObject({ cause: 'signage', current: null });
    }
);
