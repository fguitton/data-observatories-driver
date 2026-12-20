// Takeover requests (decisions 5, 24, 25, 38, 93): someone asks for a busy wall and the server
// owns the request from start to end. A Gallery presentation is the room's to give away: the
// wall's Galleries approve within a fixed 20 s. A signage loop is an operator's: the request waits
// up to 30 minutes for an operator (GAL-66, GAL-88). The requester's countdown is drawn from the
// server's expiry; *Cancel* withdraws the request, and every Gallery of that wall, on any gateway,
// drops its prompt at once.
//
// The request is kept on the wall in the database (GAL-48), so it outlives the gateway that took
// it: any gateway answers, lapses or withdraws it, and every gateway hears how it ended. Only the
// yes runs on the gateway where the requester waits, which knows what to show.
import type { TakeoverOutcome, TakeoverRequest } from '@repo/db/collections';

import { galleriesByWallId, galleryLeftAt, markOutgoing, peers } from '~/lib/busState.state';
import type { GSMessage } from '~/lib/types';
import { getCluster } from '~/server/cluster/access';
import { dbCol } from '~/server/collections';

import type { BindOutcome } from './bus.binding';

export const BIND_OVERRIDE_TIMEOUT_MS = 20_000;
/** Decision 24: a signage takeover request waits this long for an operator. Not a setting. */
export const OPERATOR_TAKEOVER_TIMEOUT_MS = 30 * 60_000;
/**
 * A signage loop plays again once its display has had no Studio editor for this long (the signage
 * runner's check). The author is told it before taking the display over (AUT-46).
 */
export const SIGNAGE_RESUME_MS = 15_000;
/**
 * GAL-47: a wall's Gallery that left this recently still counts as the room. A kiosk reload or a
 * network blip reconnects within a few seconds; 15 s covers a slow kiosk reload plus the cluster's
 * presence staleness window (five 1 s ticks), and stays shorter than a room request's 20 s, so a
 * Gallery that is really gone stops holding takeovers well before a room request would lapse.
 */
export const GALLERY_RECONNECT_GRACE_MS = 15_000;

/** Walls with a Gallery on this gateway, or one that left within the grace. Reported to peers. */
export function galleryRoomWalls(now = Date.now()): string[] {
    const walls = new Set(galleriesByWallId.keys());
    for (const [wallId, leftAt] of galleryLeftAt) {
        if (now - leftAt < GALLERY_RECONNECT_GRACE_MS) walls.add(wallId);
        else galleryLeftAt.delete(wallId);
    }
    return [...walls];
}

/**
 * Whether the wall has a room to ask (GAL-47, GAL-48): a Gallery of it other than `except`
 * connected on any gateway, or one that left within the grace. Null when any gateway's presence
 * is unknown or incomplete, which callers count as a room (fails closed).
 */
export function roomPresence(wallId: string, except?: string, now = Date.now()): boolean | null {
    for (const gallery of galleriesByWallId.get(wallId) ?? [])
        if (gallery.peer.id !== except) return true;
    const leftAt = galleryLeftAt.get(wallId);
    if (leftAt !== undefined && now - leftAt < GALLERY_RECONNECT_GRACE_MS) return true;
    const cluster = getCluster();
    if (!cluster) return false;
    const remote = cluster.remotePresence();
    if (remote === null || !cluster.wallReports().complete) return null;
    return remote.some((presence) => presence.galleries.includes(wallId));
}

/** Who may grant the wall: the room's Galleries, or an operator for a signage wall. */
export type TakeoverApprover = TakeoverRequest['approver'];

type BindOverrideResult = Extract<GSMessage, { type: 'bind_override_result' }>;

/** What a request asks for, as its asker states it. */
export interface TakeoverAsk {
    requestId: string;
    wallId: string;
    projectId: string;
    commitId: string;
    slideId: string;
    /** The wall's binding revision when asked; the room's yes binds only over it. */
    revision: number;
    source: TakeoverRequest['source'];
    requesterEmail?: string | null;
    /** The signage loop the takeover interrupts, to name it to the requester. */
    loopName?: string | null;
    /** A relaunch of the presentation on its newer release, from slide 1 (GAL-60). */
    relaunch?: { from: number | null; to: number | null };
    /** What the approver's yes does: show the request on the wall. Runs on this gateway. */
    grant: () => Promise<BindOutcome>;
}

/**
 * Requests whose requester waits on this gateway: how to carry out each one's yes, and whether
 * it is in the database yet. The database says whether a request still waits; this does not.
 */
const held = new Map<
    string,
    {
        wallId: string;
        requesterPeerId: string;
        grant: () => Promise<BindOutcome>;
        stored: boolean;
        withdrawn: boolean;
    }
>();

/** Each request this gateway knows of lapses here too, so it lapses if its gateway is gone. */
const lapses = new Map<string, ReturnType<typeof setTimeout>>();

/** This gateway's identity in a request: its cluster boot. */
const processBoot = crypto.randomUUID();
export function gatewayBoot() {
    return getCluster()?.status().boot ?? processBoot;
}

/** Whether a gateway can carry out a yes: this one, or a connected peer. */
export function takeoverHolderLive(gateway: string) {
    if (gateway === gatewayBoot()) return true;
    const status = getCluster()?.status();
    return (
        !!status && !status.stale && status.members.some((m) => m.boot === gateway && m.connected)
    );
}

function resultMessage(
    request: { requestId: string; wallId: string },
    outcome: TakeoverOutcome
): BindOverrideResult {
    return {
        type: 'bind_override_result',
        requestId: request.requestId,
        wallId: request.wallId,
        allow: outcome.allow,
        reason: outcome.reason
    };
}

/**
 * A refusal before anyone was asked, or a reply to one requester: it reaches only that requester
 * on this gateway, never the room.
 */
export function sendBindOverrideResult(requesterPeerId: string, payload: BindOverrideResult) {
    const requester = peers.get(requesterPeerId);
    if (requester) {
        markOutgoing(1, 0);
        requester.peer.send(JSON.stringify(payload));
    }
    waitingRequesters.get(requesterPeerId)?.(payload);
}

/**
 * This gateway's part of a request that ended: its requester, if it waits here, and, for a
 * request the room was asked, every Gallery of the wall here. An operator's request never reaches
 * the room (PD-45).
 */
export function deliverTakeoverResult(
    requesterPeerId: string,
    approver: TakeoverApprover,
    payload: BindOverrideResult
) {
    held.delete(payload.requestId);
    clearTimeout(lapses.get(payload.requestId));
    lapses.delete(payload.requestId);
    sendBindOverrideResult(requesterPeerId, payload);
    if (approver !== 'room') return;
    const raw = JSON.stringify(payload);
    for (const gallery of galleriesByWallId.get(payload.wallId) ?? [])
        if (gallery.peer.id !== requesterPeerId) gallery.peer.send(raw);
}

/** Tell every gateway how a request ended. */
function announce(request: TakeoverRequest, wallId: string, outcome: TakeoverOutcome) {
    const payload = resultMessage({ requestId: request.requestId, wallId }, outcome);
    getCluster()?.relay({
        kind: 'takeover_result',
        wallId,
        requester: request.requester.peer,
        approver: request.approver,
        payload: JSON.stringify(payload)
    });
    deliverTakeoverResult(request.requester.peer, request.approver, payload);
}

/** End a waiting request once and tell everyone; null when it had already ended. */
async function settle(
    wallId: string,
    requestId: string,
    outcome: TakeoverOutcome,
    when: Parameters<typeof dbCol.walls.settleTakeoverRequest>[3] = {}
) {
    const request = await dbCol.walls.settleTakeoverRequest(wallId, requestId, outcome, when);
    if (request) announce(request, wallId, outcome);
    return request;
}

/** Lapse a request at its expiry on this gateway; whichever gateway lapses it first tells all. */
export function armLapse(wallId: string, requestId: string, expiresAt: number) {
    if (lapses.has(requestId)) return;
    const timer = setTimeout(
        () => {
            lapses.delete(requestId);
            void settle(
                wallId,
                requestId,
                { allow: false, reason: 'timeout' },
                { expiredAt: Date.now() }
            )
                .catch((error) => console.warn('[WS] Could not lapse a takeover request', error))
                .finally(() => held.delete(requestId));
        },
        Math.max(0, expiresAt - Date.now())
    );
    timer.unref?.();
    lapses.set(requestId, timer);
}

/** At startup: arm the lapse of every request still waiting, including those already due. */
export async function loadTakeoverRequests() {
    for (const request of await dbCol.walls.listTakeoverRequests(0))
        armLapse(request.wallId, request.requestId, request.expiresAt);
}

/**
 * Tell the requester the room has been asked and how long the request has left, so it counts
 * down from the message's arrival without trusting its own clock.
 */
export function bindOverridePending(
    pending: Pick<TakeoverRequest, 'requestId' | 'expiresAt' | 'approver'> & {
        wallId: string;
        loopName?: string | null;
    },
    now = Date.now()
): Extract<GSMessage, { type: 'bind_override_pending' }> {
    return {
        type: 'bind_override_pending',
        requestId: pending.requestId,
        wallId: pending.wallId,
        remainingMs: Math.max(0, pending.expiresAt - now),
        approver: pending.approver,
        ...(pending.loopName ? { loopName: pending.loopName } : {})
    };
}

/**
 * Requests still being checked (permission, slide, binding reads) before the room is asked. A
 * withdrawal or disconnect in that window marks the entry; the handler checks it before it binds
 * or asks the room. Entries live only while their handler runs (`closeBindRequest` in its
 * `finally`), so the map holds at most the requests in flight.
 */
const openingBindRequests = new Map<
    string,
    { requesterPeerId: string; wallId: string; withdrawn: boolean }
>();

export function openBindRequest(requestId: string, requesterPeerId: string, wallId: string) {
    openingBindRequests.set(requestId, { requesterPeerId, wallId, withdrawn: false });
}

export function closeBindRequest(requestId: string) {
    openingBindRequests.delete(requestId);
}

export function bindRequestWithdrawn(requestId: string) {
    return openingBindRequests.get(requestId)?.withdrawn ?? false;
}

/**
 * Store a request, replacing the wall's earlier one, arm its lapse on every gateway and tell the
 * requester when it lapses. Returns the stored request, or null, asking nobody, if the requester
 * withdrew it while it was being checked or the wall's binding moved meanwhile.
 */
async function openRequest(
    requesterPeerId: string,
    ask: TakeoverAsk,
    approver: TakeoverApprover,
    requesterName: string | null,
    timeoutMs: number
) {
    if (bindRequestWithdrawn(ask.requestId)) return null;
    const { wallId, requestId } = ask;
    const mine = {
        wallId,
        requesterPeerId,
        grant: ask.grant,
        stored: false,
        withdrawn: false
    };
    held.set(requestId, mine);
    const now = Date.now();
    const request: TakeoverRequest = {
        requestId,
        approver,
        source: ask.source,
        revision: ask.revision,
        requesterEmail: ask.requesterEmail ?? null,
        requesterName,
        projectId: ask.projectId,
        commitId: ask.commitId,
        slideId: ask.slideId,
        loopName: ask.loopName ?? null,
        relaunch: ask.relaunch ?? null,
        requestedAt: now,
        expiresAt: now + timeoutMs,
        requester: { gateway: gatewayBoot(), peer: requesterPeerId },
        outcome: null
    };
    // The room's yes is fenced by the binding it was asked about. An operator's answer is its own
    // fence: the loop moves the binding on while the request waits.
    const opened = await dbCol.walls
        .openTakeoverRequest(wallId, request, approver === 'room' ? ask.revision : null)
        .catch((error) => {
            held.delete(requestId);
            throw error;
        });
    if (!opened) {
        held.delete(requestId);
        sendBindOverrideResult(
            requesterPeerId,
            resultMessage({ requestId, wallId }, { allow: false, reason: 'invalid' })
        );
        return null;
    }
    // A newer request replaces an older one; its requester and the room are told at once.
    const replaced = opened.replaced;
    if (replaced && replaced.outcome === null && replaced.requestId !== requestId)
        announce(replaced, wallId, { allow: false, reason: 'withdrawn' });
    mine.stored = true;
    // Withdrawn while it was being written: it ends before anyone is asked.
    if (mine.withdrawn || bindRequestWithdrawn(requestId)) {
        held.delete(requestId);
        await dbCol.walls.settleTakeoverRequest(wallId, requestId, {
            allow: false,
            reason: 'withdrawn'
        });
        return null;
    }
    armLapse(wallId, requestId, request.expiresAt);
    const prompt = approver === 'room' ? JSON.stringify(roomPrompt(request, wallId)) : undefined;
    getCluster()?.relay({
        kind: 'takeover',
        wallId,
        requestId,
        expiresAt: request.expiresAt,
        ...(prompt ? { prompt } : {})
    });

    // The requester draws its countdown from this expiry, not from a local timer.
    const requester = peers.get(requesterPeerId);
    if (requester) {
        markOutgoing(1, 0);
        requester.peer.send(JSON.stringify(bindOverridePending({ ...request, wallId })));
    }
    // Every Gallery of the wall is asked, here and on peers, but never the Gallery that asked
    // (flow review #12).
    if (prompt)
        for (const gallery of galleriesByWallId.get(wallId) ?? [])
            if (gallery.peer.id !== requesterPeerId) gallery.peer.send(prompt);
    return request;
}

/**
 * Ask the room: store the request, tell the requester when it lapses and prompt every Gallery of
 * the wall. Returns false, asking nobody, if the requester withdrew it while it was being checked
 * or the wall's binding moved meanwhile.
 */
export async function askTheRoom(
    requesterPeerId: string,
    ask: TakeoverAsk,
    requesterName: string | null,
    timeoutMs = BIND_OVERRIDE_TIMEOUT_MS
) {
    return !!(await openRequest(requesterPeerId, ask, 'room', requesterName, timeoutMs));
}

/**
 * Ask an operator for a signage wall (GAL-66, decision 5). The request waits 30 minutes
 * (decision 24) in Operations → Signage, where every gateway's operators see it.
 */
export async function askOperators(
    requesterPeerId: string,
    ask: TakeoverAsk,
    requesterName: string | null,
    timeoutMs = OPERATOR_TAKEOVER_TIMEOUT_MS
) {
    return !!(await openRequest(requesterPeerId, ask, 'operator', requesterName, timeoutMs));
}

/** Requesters with no bus connection, waiting for the room's answer: how each hears it. */
const waitingRequesters = new Map<string, (answer: BindOverrideResult) => void>();

/**
 * Ask the room for a requester with no bus connection, such as *Try on the display* (GAL-47),
 * and resolve with the room's answer once the request settles: granted, declined, lapsed or
 * replaced. Aborting withdraws the request, and the room's prompt goes at once.
 */
export function askTheRoomAndWait(
    ask: TakeoverAsk,
    requesterName: string | null,
    signal?: AbortSignal
): Promise<BindOverrideResult> {
    const requester = 'waiting:' + ask.requestId;
    return new Promise((resolve, reject) => {
        const withdraw = () => void withdrawBindOverride(requester, ask.requestId, ask.wallId);
        waitingRequesters.set(requester, (answer) => {
            waitingRequesters.delete(requester);
            signal?.removeEventListener('abort', withdraw);
            resolve(answer);
        });
        signal?.addEventListener('abort', withdraw, { once: true });
        askTheRoom(requester, ask, requesterName).then(
            () => {
                if (signal?.aborted) withdraw();
            },
            (error) => {
                waitingRequesters.delete(requester);
                signal?.removeEventListener('abort', withdraw);
                reject(error);
            }
        );
    });
}

/** Why a requester waiting over HTTP did not get the display, as that person reads it. */
export function roomRefusal(reason: BindOverrideResult['reason']) {
    if (reason === 'denied') return 'The room kept the display. Nothing changed.';
    if (reason === 'timeout')
        return `Nobody in the room answered within ${BIND_OVERRIDE_TIMEOUT_MS / 1000} seconds. Nothing changed.`;
    if (reason === 'withdrawn')
        return 'A newer request for this display replaced yours. Nothing changed.';
    return 'Someone else changed what this display shows. Try again.';
}

function roomPrompt(
    request: TakeoverRequest,
    wallId: string,
    now = Date.now()
): Extract<GSMessage, { type: 'bind_override_requested' }> {
    return {
        type: 'bind_override_requested',
        requestId: request.requestId,
        wallId,
        projectId: request.projectId,
        commitId: request.commitId,
        slideId: request.slideId,
        remainingMs: Math.max(0, request.expiresAt - now),
        source: request.source,
        ...(request.requesterName ? { requesterName: request.requesterName } : {}),
        ...(request.relaunch ? { relaunch: request.relaunch } : {})
    };
}

/**
 * A Gallery that joins while its room is being asked is asked too, with the time still left: a
 * Gallery briefly away when the request came does not miss it (away Gallery), whichever gateway
 * either is on.
 */
export async function promptJoiningGallery(
    peer: { id: string; send: (raw: string) => void },
    wallId: string
) {
    const request = await dbCol.walls.takeoverRequest(wallId);
    if (
        !request ||
        request.outcome !== null ||
        request.approver !== 'room' ||
        request.expiresAt <= Date.now() ||
        request.requester.peer === peer.id
    )
        return;
    peer.send(JSON.stringify(roomPrompt(request, wallId)));
}

/**
 * The requester's connection came back after its gateway restarted or it reconnected elsewhere:
 * it waits here now. It hears the time left, or how the request ended while it was away; a
 * request replaced meanwhile ended as `withdrawn`. Only the person who asked resumes it.
 */
export async function resumeTakeover(
    requesterPeerId: string,
    requesterEmail: string,
    wallId: string,
    requestId: string,
    grantFor: (request: TakeoverRequest) => () => Promise<BindOutcome>
) {
    const ended = (outcome: TakeoverOutcome) =>
        sendBindOverrideResult(requesterPeerId, resultMessage({ requestId, wallId }, outcome));
    const request = await dbCol.walls.takeoverRequest(wallId);
    if (!request || request.requestId !== requestId)
        return ended({ allow: false, reason: 'withdrawn' });
    if (request.requesterEmail !== requesterEmail || request.requester.peer.startsWith('waiting:'))
        return;
    if (request.outcome) return ended(request.outcome);
    const mine = {
        wallId,
        requesterPeerId,
        grant: grantFor(request),
        stored: true,
        withdrawn: false
    };
    held.set(requestId, mine);
    const attached = await dbCol.walls.attachTakeoverRequester(wallId, requestId, {
        gateway: gatewayBoot(),
        peer: requesterPeerId
    });
    if (!attached) {
        held.delete(requestId);
        const now = await dbCol.walls.takeoverRequest(wallId);
        return ended(
            now?.requestId === requestId && now.outcome
                ? now.outcome
                : { allow: false, reason: 'withdrawn' }
        );
    }
    armLapse(wallId, requestId, attached.expiresAt);
    const requester = peers.get(requesterPeerId);
    if (requester) {
        markOutgoing(1, 0);
        requester.peer.send(JSON.stringify(bindOverridePending({ ...attached, wallId })));
    }
}

/**
 * Answer a waiting request, from any gateway. Only the approver it was routed to may answer: the
 * room for a Gallery presentation, an operator for a signage wall (decision 5); the Gallery that
 * asked cannot answer its own request (flow review #12). A no ends it here; a yes runs where the
 * requester waits. `ended` when the requester's gateway is gone, so nobody can act on the yes.
 */
export async function decideTakeover(input: {
    wallId: string;
    requestId: string;
    allow: boolean;
    approver: TakeoverApprover;
    answeredBy?: string;
}): Promise<{ status: 'answered' | 'ended' | 'gone'; requesterEmail: string | null }> {
    const { wallId, requestId, approver } = input;
    const now = Date.now();
    const request = await dbCol.walls.takeoverRequest(wallId);
    if (
        !request ||
        request.requestId !== requestId ||
        request.outcome !== null ||
        request.approver !== approver ||
        request.expiresAt <= now ||
        request.requester.peer === input.answeredBy
    )
        return { status: 'gone', requesterEmail: null };
    const answered = (ok: unknown, status: 'answered' | 'ended' = 'answered') => ({
        status: ok ? status : ('gone' as const),
        requesterEmail: request.requesterEmail
    });
    const when = { approver, unexpiredAt: now, requesterPeer: request.requester.peer };
    if (!input.allow)
        return answered(await settle(wallId, requestId, { allow: false, reason: 'denied' }, when));
    if (request.requester.gateway === gatewayBoot())
        return answered(await grantHere(wallId, requestId));
    if (!takeoverHolderLive(request.requester.gateway))
        return answered(
            await settle(wallId, requestId, { allow: false, reason: 'withdrawn' }, when),
            'ended'
        );
    getCluster()?.relay({ kind: 'takeover_grant', wallId, requestId });
    return answered(true);
}

/**
 * Carry out a yes for a requester waiting on this gateway: the request ends as granted once,
 * then the wall is bound, fenced as the request was. False when it waits elsewhere or has ended.
 */
export async function grantHere(wallId: string, requestId: string) {
    const mine = held.get(requestId);
    if (!mine?.stored || mine.wallId !== wallId) return false;
    const approved: TakeoverOutcome = { allow: true, reason: 'approved' };
    const request = await dbCol.walls.settleTakeoverRequest(wallId, requestId, approved, {
        requesterPeer: mine.requesterPeerId,
        unexpiredAt: Date.now()
    });
    if (!request) return false;
    const result = await mine.grant().catch((error) => {
        console.warn('[WS] A granted takeover could not bind', error);
        return { ok: false as const, error: 'bind_failed' as const };
    });
    const outcome: TakeoverOutcome = result.ok
        ? approved
        : { allow: false, reason: result.error === 'unknown_wall' ? 'unknown_wall' : 'invalid' };
    if (!result.ok) await dbCol.walls.recordTakeoverOutcome(wallId, requestId, outcome);
    announce(request, wallId, outcome);
    return true;
}

/** A requester that leaves withdraws every request it has, asked or still being checked. */
export function withdrawRequesterBindOverrides(requesterPeerId: string) {
    for (const [requestId, mine] of held)
        if (mine.requesterPeerId === requesterPeerId)
            void withdrawBindOverride(requesterPeerId, requestId, mine.wallId).catch((error) =>
                console.warn('[WS] Could not withdraw a takeover request', error)
            );
    for (const opening of openingBindRequests.values())
        if (opening.requesterPeerId === requesterPeerId) opening.withdrawn = true;
}

/**
 * Withdraw a takeover request. Only the requester's own connection may withdraw it. The result
 * reaches the Gallery as `withdrawn`, which removes its prompt. A request still being checked is
 * marked so the room is never asked; only the requester hears of it.
 */
export async function withdrawBindOverride(
    requesterPeerId: string,
    requestId: string,
    wallId: string
) {
    const withdrawn: TakeoverOutcome = { allow: false, reason: 'withdrawn' };
    const mine = held.get(requestId);
    if (mine && mine.requesterPeerId === requesterPeerId && mine.wallId === wallId) {
        if (mine.stored)
            return !!(await settle(wallId, requestId, withdrawn, {
                requesterPeer: requesterPeerId
            }));
        if (mine.withdrawn) return false;
        mine.withdrawn = true;
        sendBindOverrideResult(requesterPeerId, resultMessage({ requestId, wallId }, withdrawn));
        return true;
    }
    const opening = openingBindRequests.get(requestId);
    if (mine || opening?.requesterPeerId !== requesterPeerId || opening.wallId !== wallId)
        return false;
    if (opening.withdrawn) return false;
    opening.withdrawn = true;
    sendBindOverrideResult(requesterPeerId, resultMessage({ requestId, wallId }, withdrawn));
    return true;
}
