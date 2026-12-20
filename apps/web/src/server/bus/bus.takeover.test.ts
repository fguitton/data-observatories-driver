import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';

import type { TakeoverOutcome } from '@repo/db/collections';
import type { Peer } from 'crossws';

import type { PeerEntry } from '~/lib/busState.state';
import type { Relay } from '~/server/cluster/protocol';

// Takeover requests live on the wall in the database (GAL-48), so they outlive the gateway that
// took them. Against a real database (LIBRARY_TEST_MONGO), like the other database tests.
const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');
// The bus binds to the database when it is first imported. In a run of the whole suite another
// file has imported it without one, so these tests run in their own process, where they are first.
const isolated = process.env.VIZZY_TAKEOVER_PROCESS === '1';
const run = test.skipIf(!uri || !isolated);
test.skipIf(!uri || isolated)(
    'takeover requests (in their own process)',
    () => {
        const child = Bun.spawnSync(
            [process.execPath, 'test', '--conditions=production', import.meta.path],
            { env: { ...process.env, VIZZY_TAKEOVER_PROCESS: '1' }, stderr: 'pipe' }
        );
        const report = child.stderr.toString();
        expect(report).toMatch(/ [1-9]\d* pass/);
        expect(report).toContain(' 0 fail');
        expect(child.exitCode).toBe(0);
    },
    120_000
);

let modules: {
    takeover: typeof import('./bus.takeover');
    state: typeof import('~/lib/busState.state');
    collections: typeof import('~/server/collections');
    slots: typeof import('~/server/processSlot');
    access: typeof import('~/server/cluster/access');
    db: (typeof import('@repo/db'))['db'];
};

beforeAll(async () => {
    if (!uri || !isolated) return;
    const url = new URL(uri);
    url.pathname = '/takeover_' + crypto.randomUUID().replaceAll('-', '');
    process.env.SERVER_DATABASE_URL = url.toString();
    modules = {
        takeover: await import('./bus.takeover'),
        state: await import('~/lib/busState.state'),
        collections: await import('~/server/collections'),
        slots: await import('~/server/processSlot'),
        access: await import('~/server/cluster/access'),
        db: (await import('@repo/db')).db
    };
});

afterAll(async () => {
    if (!uri || !isolated) return;
    await modules.db.dropDatabase();
});

afterEach(() => {
    if (!uri || !isolated) return;
    delete modules.slots.processSlots[modules.access.clusterSlot];
    modules.state.peers.clear();
    modules.state.galleriesByWallId.clear();
});

function connection(id: string, meta: PeerEntry['meta']) {
    const sent: { type: string; [key: string]: unknown }[] = [];
    const peer = { id, send: (raw: string) => sent.push(JSON.parse(raw)) } as unknown as Peer;
    return { entry: { peer, meta } as PeerEntry, sent };
}

/** A requester connected to this gateway. */
function requester(id = 'requester') {
    const studio = connection(id, { specimen: 'editor' });
    modules.state.peers.set(id, studio.entry);
    return studio;
}

/** The wall's Galleries on this gateway. */
function room(wallId: string, ...ids: string[]) {
    const galleries = ids.map((id) => connection(id, { specimen: 'gallery', wallId }));
    modules.state.galleriesByWallId.set(wallId, new Set(galleries.map((g) => g.entry)));
    return galleries;
}

/**
 * Pose as one gateway of a cluster whose members are `members`; relayed events are collected.
 * Changing `as.boot` moves this process to another gateway's seat.
 */
function cluster(boot: string, members: { boot: string; connected: boolean }[]) {
    const relayed: Relay[] = [];
    const as = { boot };
    modules.slots.processSlots[modules.access.clusterSlot] = {
        current: {
            status: () => ({ boot: as.boot, stale: false, members }),
            relay: (event: Relay) => relayed.push(event),
            remotePresence: () => [],
            wallReports: () => ({ reports: [], complete: true })
        },
        stop: async () => {}
    };
    return { relayed, as };
}

async function wall(wallId: string) {
    // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
    await modules.db.collection('walls').insertOne({
        wallId,
        name: wallId,
        createdAt: new Date(),
        updatedAt: new Date(),
        _version: 2
    });
}

const stored = (wallId: string) => modules.collections.dbCol.walls.takeoverRequest(wallId);

/** A request whose yes is counted, never bound. */
function ask(wallId: string, requestId: string, granted: string[] = []) {
    return {
        requestId,
        wallId,
        projectId: 'p',
        commitId: 'c',
        slideId: 's',
        revision: 0,
        source: 'live' as const,
        requesterEmail: 'author@example.test',
        grant: async () => {
            granted.push(requestId);
            return { ok: true as const, resolvedSlideId: 's' };
        }
    };
}

const result = (
    wallId: string,
    requestId: string,
    reason: TakeoverOutcome['reason'],
    allow = false
) => ({
    type: 'bind_override_result' as const,
    requestId,
    wallId,
    allow,
    reason
});

async function until(check: () => boolean | Promise<boolean>, ms = 3_000) {
    const start = Date.now();
    while (!(await check())) {
        if (Date.now() - start > ms) throw Error('Timed out waiting');
        await Bun.sleep(20);
    }
}

run('Cancel withdraws the request and reaches the Gallery at once', async () => {
    const { takeover } = modules;
    const wallId = 'cancel';
    await wall(wallId);
    const studio = requester();
    const [gallery] = room(wallId, 'gallery');
    expect(await takeover.askTheRoom('requester', ask(wallId, 'r1'), 'Ada', 200)).toBe(true);
    expect(gallery.sent).toEqual([
        expect.objectContaining({ type: 'bind_override_requested', requesterName: 'Ada' })
    ]);

    // Another connection cannot withdraw it, and the Gallery hears nothing more.
    expect(await takeover.withdrawBindOverride('stranger', 'r1', wallId)).toBe(false);
    expect(await takeover.withdrawBindOverride('requester', 'r1', 'another-wall')).toBe(false);
    expect(gallery.sent).toHaveLength(1);

    expect(await takeover.withdrawBindOverride('requester', 'r1', wallId)).toBe(true);
    expect(gallery.sent[1]).toEqual(result(wallId, 'r1', 'withdrawn'));
    expect(studio.sent.at(-1)).toEqual(result(wallId, 'r1', 'withdrawn'));
    expect((await stored(wallId))?.outcome).toEqual({ allow: false, reason: 'withdrawn' });
    // No lapse follows the withdrawal.
    await Bun.sleep(300);
    expect(studio.sent).toHaveLength(2);
    expect(await takeover.withdrawBindOverride('requester', 'r1', wallId)).toBe(false);
});

run('Cancel before the room is asked: the room is never prompted', async () => {
    const { takeover } = modules;
    const wallId = 'cancel-early';
    await wall(wallId);
    const studio = requester();
    const [gallery] = room(wallId, 'gallery');
    takeover.openBindRequest('r2', 'requester', wallId);
    expect(await takeover.withdrawBindOverride('stranger', 'r2', wallId)).toBe(false);
    expect(await takeover.withdrawBindOverride('requester', 'r2', wallId)).toBe(true);
    expect(studio.sent).toEqual([result(wallId, 'r2', 'withdrawn')]);
    expect(await takeover.askTheRoom('requester', ask(wallId, 'r2'), null)).toBe(false);
    takeover.closeBindRequest('r2');
    expect(gallery.sent).toEqual([]);
    expect(await stored(wallId)).toBeNull();
    expect(studio.sent).toHaveLength(1);
});

run('the room is asked, then the request lapses and both sides are told', async () => {
    const { takeover } = modules;
    const wallId = 'lapse';
    await wall(wallId);
    const studio = requester();
    const [gallery] = room(wallId, 'gallery');
    expect(await takeover.askTheRoom('requester', ask(wallId, 'r3'), 'Ada', 100)).toBe(true);
    expect(studio.sent).toEqual([
        expect.objectContaining({ type: 'bind_override_pending', requestId: 'r3' })
    ]);
    await until(() => studio.sent.length === 2);
    expect(studio.sent[1]).toEqual(result(wallId, 'r3', 'timeout'));
    expect(gallery.sent[1]).toEqual(result(wallId, 'r3', 'timeout'));
    expect((await stored(wallId))?.outcome).toEqual({ allow: false, reason: 'timeout' });
});

// The binding moved after the requester's checks: nobody is asked, nothing can bind.
run('a request over a binding that has moved on is refused', async () => {
    const { takeover } = modules;
    const wallId = 'stale';
    await wall(wallId);
    const studio = requester();
    const [gallery] = room(wallId, 'gallery');
    const stale = { ...ask(wallId, 'r4'), revision: 3 };
    expect(await takeover.askTheRoom('requester', stale, null)).toBe(false);
    expect(studio.sent).toEqual([result(wallId, 'r4', 'invalid')]);
    expect(gallery.sent).toEqual([]);
    expect(await stored(wallId)).toBeNull();
});

run('a newer request replaces the waiting one; its requester and the room hear it', async () => {
    const { takeover } = modules;
    const wallId = 'replace';
    await wall(wallId);
    const first = requester('first');
    requester('second');
    const [gallery] = room(wallId, 'gallery');
    await takeover.askTheRoom('first', ask(wallId, 'older'), null);
    await takeover.askTheRoom('second', ask(wallId, 'newer'), null);
    expect(first.sent.at(-1)).toEqual(result(wallId, 'older', 'withdrawn'));
    expect(gallery.sent.map((m) => [m.type, m.requestId])).toEqual([
        ['bind_override_requested', 'older'],
        ['bind_override_result', 'older'],
        ['bind_override_requested', 'newer']
    ]);
    await takeover.withdrawBindOverride('second', 'newer', wallId);
});

// GAL-48: the room's Gallery may be on another gateway than the requester.
run('a request asked on one gateway is answered from another', async () => {
    const { takeover } = modules;
    const wallId = 'across';
    await wall(wallId);
    const members = [
        { boot: 'gateway-a', connected: true },
        { boot: 'gateway-b', connected: true }
    ];
    const { relayed, as } = cluster('gateway-a', members);
    const studio = requester();
    const granted: string[] = [];
    await takeover.askTheRoom('requester', ask(wallId, 'yes', granted), 'Ada');
    // Every gateway hears of it, to prompt its Galleries and lapse it on time.
    expect(relayed).toEqual([
        expect.objectContaining({
            kind: 'takeover',
            wallId,
            requestId: 'yes',
            prompt: expect.any(String)
        })
    ]);
    expect((await stored(wallId))?.requester).toEqual({
        gateway: 'gateway-a',
        peer: 'requester'
    });

    // The Gallery on gateway B says yes: the gateway where the requester waits is asked to bind.
    as.boot = 'gateway-b';
    expect(
        await takeover.decideTakeover({
            wallId,
            requestId: 'yes',
            allow: true,
            approver: 'room',
            answeredBy: 'gallery-b'
        })
    ).toEqual({ status: 'answered', requesterEmail: 'author@example.test' });
    expect(relayed.at(-1)).toEqual({ kind: 'takeover_grant', wallId, requestId: 'yes' });
    expect(granted).toEqual([]);

    // Gateway A receives it and binds; every gateway is told, and the requester here.
    as.boot = 'gateway-a';
    expect(await takeover.grantHere(wallId, 'yes')).toBe(true);
    expect(granted).toEqual(['yes']);
    expect(studio.sent.at(-1)).toEqual(result(wallId, 'yes', 'approved', true));
    expect(relayed.at(-1)).toEqual({
        kind: 'takeover_result',
        wallId,
        requester: 'requester',
        approver: 'room',
        payload: JSON.stringify(result(wallId, 'yes', 'approved', true))
    });
    // Answered once: a second yes finds nothing.
    expect(await takeover.grantHere(wallId, 'yes')).toBe(false);

    // A no from gateway B ends the request there; gateway A tells its requester from the relay.
    const another = requester('another');
    await takeover.askTheRoom('another', ask(wallId, 'no'), null);
    as.boot = 'gateway-b';
    expect(
        (await takeover.decideTakeover({ wallId, requestId: 'no', allow: false, approver: 'room' }))
            .status
    ).toBe('answered');
    const told = relayed.at(-1) as Extract<Relay, { kind: 'takeover_result' }>;
    expect(told).toMatchObject({ kind: 'takeover_result', requester: 'another' });
    expect((await stored(wallId))?.outcome).toEqual({ allow: false, reason: 'denied' });
    as.boot = 'gateway-a';
    takeover.deliverTakeoverResult(told.requester, told.approver, JSON.parse(told.payload));
    expect(another.sent.at(-1)).toEqual(result(wallId, 'no', 'denied'));
});

// Flow review #12: a Gallery asking for its own wall neither sees nor answers its own request.
run('the Gallery that asks is not prompted and cannot answer', async () => {
    const { takeover } = modules;
    const wallId = 'own-request';
    await wall(wallId);
    const [asking, presenting] = room(wallId, 'asking', 'presenting');
    modules.state.peers.set('asking', asking.entry);
    await takeover.askTheRoom(
        'asking',
        { ...ask(wallId, 'g1'), source: 'gallery' },
        'Another Gallery'
    );
    expect(presenting.sent).toEqual([
        expect.objectContaining({ type: 'bind_override_requested', requestId: 'g1' })
    ]);
    expect(asking.sent).toEqual([
        expect.objectContaining({ type: 'bind_override_pending', requestId: 'g1' })
    ]);
    const answer = (approver: 'room' | 'operator', answeredBy?: string) =>
        takeover.decideTakeover({ wallId, requestId: 'g1', allow: true, approver, answeredBy });
    expect((await answer('room', 'asking')).status).toBe('gone');
    // Nor does an operator answer what the room was asked (decision 5).
    expect((await answer('operator')).status).toBe('gone');
    await takeover.withdrawBindOverride('asking', 'g1', wallId);
});

// GAL-48: the requester's gateway restarted. The request is still in the database: it lapses on
// time from any gateway, the room's prompt closes, and Studio, back on another gateway, is told.
run('a request whose gateway is gone lapses, and its requester hears it on return', async () => {
    const { takeover, collections } = modules;
    const wallId = 'gateway-gone';
    await wall(wallId);
    const [gallery] = room(wallId, 'gallery');
    const lost = (requestId: string, expiresAt: number) =>
        collections.dbCol.walls.openTakeoverRequest(
            wallId,
            {
                requestId,
                approver: 'room',
                source: 'live',
                revision: 0,
                requesterEmail: 'author@example.test',
                requesterName: 'Ada',
                projectId: 'p',
                commitId: 'c',
                slideId: 's',
                loopName: null,
                relaunch: null,
                requestedAt: Date.now(),
                expiresAt,
                requester: { gateway: 'previous-boot', peer: 'previous-peer' },
                outcome: null
            },
            null
        );

    // Asked through a gateway that has since restarted. This gateway lapses it at its expiry.
    await lost('lost', Date.now() + 200);
    await takeover.loadTakeoverRequests();
    // A Gallery joining meanwhile is asked, with the time left.
    const joining = connection('joining', { specimen: 'gallery', wallId });
    await takeover.promptJoiningGallery(joining.entry.peer, wallId);
    expect(joining.sent).toEqual([
        expect.objectContaining({ type: 'bind_override_requested', requestId: 'lost' })
    ]);
    await until(async () => (await stored(wallId))?.outcome !== null);
    expect((await stored(wallId))?.outcome).toEqual({ allow: false, reason: 'timeout' });
    expect(gallery.sent).toEqual([result(wallId, 'lost', 'timeout')]);

    // Studio reconnects to this gateway and asks after its request: it ran out.
    const back = requester('back');
    const busGrant = () => async () => ({ ok: true as const, resolvedSlideId: 's' });
    await takeover.resumeTakeover('back', 'author@example.test', wallId, 'lost', busGrant);
    expect(back.sent).toEqual([result(wallId, 'lost', 'timeout')]);

    // Back before it lapsed: it waits here now, with the time left, and lapses to this requester.
    await lost('resumed', Date.now() + 300);
    // Someone else cannot take it over.
    await takeover.resumeTakeover('back', 'other@example.test', wallId, 'resumed', busGrant);
    expect(back.sent).toHaveLength(1);
    await takeover.resumeTakeover('back', 'author@example.test', wallId, 'resumed', busGrant);
    expect(back.sent[1]).toMatchObject({ type: 'bind_override_pending', requestId: 'resumed' });
    expect((await stored(wallId))?.requester.peer).toBe('back');
    await until(() => back.sent.length === 3);
    expect(back.sent[2]).toEqual(result(wallId, 'resumed', 'timeout'));

    // A request replaced while Studio was away ended for it.
    await takeover.resumeTakeover('back', 'author@example.test', wallId, 'older', busGrant);
    expect(back.sent[3]).toEqual(result(wallId, 'older', 'withdrawn'));

    // A yes for a requester whose gateway is gone cannot be carried out: it ends, the room is told.
    cluster('gateway-b', [{ boot: 'gateway-b', connected: true }]);
    await lost('unreachable', Date.now() + 60_000);
    const answer = await takeover.decideTakeover({
        wallId,
        requestId: 'unreachable',
        allow: true,
        approver: 'room'
    });
    expect(answer.status).toBe('ended');
    expect(gallery.sent.at(-1)).toEqual(result(wallId, 'unreachable', 'withdrawn'));
});

run('the pending message carries the time left, not a clock reading', () => {
    const { takeover } = modules;
    const expiresAt = Date.now() + takeover.BIND_OVERRIDE_TIMEOUT_MS;
    expect(
        takeover.bindOverridePending(
            { requestId: 'r', wallId: 'w', expiresAt, approver: 'room' },
            expiresAt - 20_000
        )
    ).toEqual({
        type: 'bind_override_pending',
        requestId: 'r',
        wallId: 'w',
        remainingMs: 20_000,
        approver: 'room'
    });
    expect(takeover.BIND_OVERRIDE_TIMEOUT_MS).toBe(20_000);
});

// GAL-66, GAL-88: a signage takeover waits for an operator, 30 minutes at most (decision 24).
run('a signage request waits for an operator and never reaches the room', async () => {
    const { takeover, collections } = modules;
    expect(takeover.OPERATOR_TAKEOVER_TIMEOUT_MS).toBe(30 * 60_000);
    const wallId = 'signage';
    await wall(wallId);
    const studio = requester();
    const [gallery] = room(wallId, 'gallery');
    const signage = { ...ask(wallId, 'o1'), loopName: 'Welcome' };
    expect(await takeover.askOperators('requester', signage, 'Ada', 150)).toBe(true);
    expect(studio.sent).toEqual([
        expect.objectContaining({
            type: 'bind_override_pending',
            requestId: 'o1',
            approver: 'operator',
            loopName: 'Welcome'
        })
    ]);
    // Operations lists it; the room's requests are not an operator's.
    const queue = () => collections.dbCol.walls.listTakeoverRequests(Date.now(), 'operator');
    expect(await queue()).toEqual([
        expect.objectContaining({ wallId, requestId: 'o1', loopName: 'Welcome' })
    ]);
    await until(() => studio.sent.length === 2);
    expect(studio.sent[1]).toEqual(result(wallId, 'o1', 'timeout'));
    expect(gallery.sent).toEqual([]);
    expect(await queue()).toEqual([]);
});

// GAL-47: *Try on the display* waits over HTTP for the room. Leaving withdraws its request.
run('a requester waiting for the room hears the answer, and leaving withdraws it', async () => {
    const { takeover } = modules;
    const wallId = 'waiting';
    await wall(wallId);
    const [gallery] = room(wallId, 'gallery');
    const leave = new AbortController();
    const answer = takeover.askTheRoomAndWait(ask(wallId, 'w1'), 'Ada', leave.signal);
    await until(() => gallery.sent.length === 1);
    leave.abort();
    expect(await answer).toEqual(result(wallId, 'w1', 'withdrawn'));
    expect(gallery.sent[1]).toEqual(result(wallId, 'w1', 'withdrawn'));

    // Answered: the yes runs here and the waiting requester hears it.
    const granted: string[] = [];
    const asked = takeover.askTheRoomAndWait(ask(wallId, 'w2', granted), 'Ada');
    await until(() => gallery.sent.length === 3);
    const decision = { wallId, requestId: 'w2', allow: true, approver: 'room' as const };
    expect((await takeover.decideTakeover(decision)).status).toBe('answered');
    expect(await asked).toEqual(result(wallId, 'w2', 'approved', true));
    expect(granted).toEqual(['w2']);
});

// #18 b: an operator's answer lands only where the requester can still be shown it.
run('a gateway can carry out a yes only while it is connected', () => {
    const { takeover } = modules;
    cluster('me', [
        { boot: 'me', connected: true },
        { boot: 'peer', connected: true },
        { boot: 'gone', connected: false }
    ]);
    expect(takeover.takeoverHolderLive('me')).toBe(true);
    expect(takeover.takeoverHolderLive('peer')).toBe(true);
    expect(takeover.takeoverHolderLive('gone')).toBe(false);
    expect(takeover.takeoverHolderLive('unknown')).toBe(false);
});
