import type { BindWallFailure } from './types';

interface WallBindingChanged {
    wallId: string;
    bound: boolean;
    projectId?: string;
    commitId?: string;
}

interface BindWallResult {
    requestId: string;
    wallId: string;
    ok: boolean;
    reason?: BindWallFailure;
}

interface BindWallMessage {
    type: 'bind_wall';
    requestId: string;
    wallId: string;
    projectId: string;
    commitId: string;
    /** A slide id, or `default` for the presentation's first slide. */
    slideId: string;
}

/** The room was asked for the wall, or answered (flow review #12). */
type BindOverride =
    | {
          type: 'bind_override_pending';
          requestId: string;
          remainingMs: number;
          approver: 'room' | 'operator';
          loopName?: string;
      }
    | {
          type: 'bind_override_result';
          requestId: string;
          allow: boolean;
          reason?: 'approved' | 'denied' | 'timeout' | 'withdrawn' | string;
      };

interface WithdrawMessage {
    type: 'withdraw_bind_request';
    requestId: string;
    wallId: string;
}

interface GalleryBindingClient {
    sendJSON(message: BindWallMessage | WithdrawMessage): boolean | void;
    onWallBindingChanged(callback: (change: WallBindingChanged) => void): () => void;
    onBindWallResult(callback: (result: BindWallResult) => void): () => void;
    onBindOverride(callback: (message: BindOverride) => void): () => void;
}

/** The wall's layout, to say which presentation it needs. */
interface WallShape {
    columns: number;
    rows: number;
}

/**
 * What the Gallery says when a bind changed nothing (GAL-20): "Nothing changed, because …".
 * `null` is a bind the server never answered.
 */
export function bindFailureMessage(reason: BindWallFailure | null, wall?: WallShape | null) {
    const because = {
        not_allowed: 'this Gallery cannot show on that display',
        signage_owned: 'signage runs on this display',
        unknown_wall: 'this display is not set up',
        invalid_slide: 'this release changed. Try again',
        invalid_commit: 'this release changed. Try again',
        invalid_stage: 'this release changed. Try again',
        stale_binding: 'this release changed. Try again',
        layout_mismatch: wall
            ? `this display needs a ${wall.columns} × ${wall.rows} presentation`
            : 'this presentation does not fit this display',
        bind_failed: 'the display did not respond',
        room_kept: 'the Gallery presenting on this display kept it',
        no_answer: 'nobody at the other Gallery answered',
        replaced: 'a newer request for this display replaced yours',
        room_unreachable:
            'the Gallery presenting on this display can’t be reached. Try again in a moment',
        operator_declined: 'an operator declined. The loop keeps playing',
        operator_no_answer: 'no operator answered within 30 minutes. The loop keeps playing',
        cancelled: 'you cancelled the request'
    } satisfies Record<BindWallFailure, string>;
    return `Nothing changed, because ${reason ? because[reason] : because.bind_failed}.`;
}

/** A bind that changed nothing: the server's reason, or `null` when it never answered. */
export class BindWallRefused extends Error {
    constructor(readonly reason: BindWallFailure | null) {
        super(reason ?? 'no_answer');
    }
}

function newRequestId() {
    return `bind_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Confirm the requested binding before reporting success or issuing a controller grant. A refusal
 * rejects at once with the server's reason; silence rejects at the timeout with no reason.
 */
/** A request that waits for someone to answer: the room's Galleries, or an operator. */
export interface BindWait {
    approver: 'room' | 'operator';
    remainingMs: number;
    loopName?: string;
    /** *Cancel request*: withdraw it; nothing changes on the display. */
    cancel: () => void;
}

/** What the Gallery says while an operator decides (GAL-66, decision 112). */
export function operatorWaitMessage(wait: BindWait) {
    const loop = wait.loopName ? `The ${wait.loopName} loop` : 'The loop';
    return `Waiting for an operator to approve. ${loop} keeps playing until then; your request waits up to 30 minutes.`;
}

export function bindGalleryWallAndWait(
    client: GalleryBindingClient,
    input: { wallId: string; projectId: string; commitId: string; slideId?: string },
    timeoutMs = 15_000,
    onWait?: (wait: BindWait) => void
): Promise<void> {
    const requestId = newRequestId();
    let approver: BindWait['approver'] = 'room';
    let cancelled = false;
    const cancel = () => {
        cancelled = true;
        client.sendJSON({ type: 'withdraw_bind_request', requestId, wallId: input.wallId });
    };
    return new Promise((resolve, reject) => {
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        const stop = () => {
            clearTimeout(timeoutId);
            unsubscribe();
            unsubscribeResult();
            unsubscribeOverride();
        };
        const lapse = (ms: number) => {
            clearTimeout(timeoutId);
            timeoutId = setTimeout(() => {
                stop();
                reject(new BindWallRefused(null));
            }, ms);
        };
        const unsubscribe = client.onWallBindingChanged((change) => {
            if (
                change.wallId !== input.wallId ||
                !change.bound ||
                change.projectId !== input.projectId ||
                change.commitId !== input.commitId
            ) {
                return;
            }
            stop();
            resolve();
        });
        const unsubscribeResult = client.onBindWallResult((result) => {
            if (result.requestId !== requestId || result.ok) return;
            stop();
            reject(new BindWallRefused(result.reason ?? null));
        });
        // Another Gallery presents on this wall: it has the server's window to answer.
        const unsubscribeOverride = client.onBindOverride((message) => {
            if (message.requestId !== requestId) return;
            if (message.type === 'bind_override_pending') {
                approver = message.approver;
                lapse(Math.max(0, message.remainingMs) + timeoutMs);
                onWait?.({
                    approver,
                    remainingMs: message.remainingMs,
                    ...(message.loopName ? { loopName: message.loopName } : {}),
                    cancel
                });
                return;
            }
            stop();
            if (message.allow) return resolve();
            const operator = approver === 'operator';
            reject(
                new BindWallRefused(
                    message.reason === 'denied'
                        ? operator
                            ? 'operator_declined'
                            : 'room_kept'
                        : message.reason === 'timeout'
                          ? operator
                              ? 'operator_no_answer'
                              : 'no_answer'
                          : message.reason === 'withdrawn'
                            ? cancelled
                                ? 'cancelled'
                                : 'replaced'
                            : 'bind_failed'
                )
            );
        });
        lapse(timeoutMs);
        try {
            const { slideId = 'default', ...target } = input;
            if (client.sendJSON({ type: 'bind_wall', requestId, ...target, slideId }) === false) {
                throw new Error('Gallery connection is not ready');
            }
        } catch (error) {
            stop();
            reject(error);
        }
    });
}
