import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    BindWallRefused,
    bindFailureMessage,
    bindGalleryWallAndWait,
    operatorWaitMessage,
    type BindWait
} from './galleryBindAck';
import type { BindWallFailure } from './types';

type Change = { wallId: string; bound: boolean; projectId?: string; commitId?: string };
type Result = { requestId: string; wallId: string; ok: boolean; reason?: BindWallFailure };
type Override =
    | {
          type: 'bind_override_pending';
          requestId: string;
          remainingMs: number;
          approver: 'room' | 'operator';
          loopName?: string;
      }
    | { type: 'bind_override_result'; requestId: string; allow: boolean; reason?: string };

/** A Gallery socket stand-in: records what was sent and lets the test answer. */
function fakeClient(send: (message: { requestId: string; wallId: string }) => boolean | void) {
    const state = {
        onChange: null as ((change: Change) => void) | null,
        onResult: null as ((result: Result) => void) | null,
        onOverride: null as ((message: Override) => void) | null,
        subscribed: 0
    };
    return {
        state,
        client: {
            sendJSON: send,
            onWallBindingChanged: (callback: (change: Change) => void) => {
                state.onChange = callback;
                state.subscribed += 1;
                return () => void (state.subscribed -= 1);
            },
            onBindWallResult: (callback: (result: Result) => void) => {
                state.onResult = callback;
                state.subscribed += 1;
                return () => void (state.subscribed -= 1);
            },
            onBindOverride: (callback: (message: Override) => void) => {
                state.onOverride = callback;
                state.subscribed += 1;
                return () => void (state.subscribed -= 1);
            }
        }
    };
}

const target = { wallId: 'wall-a', projectId: 'project-a', commitId: 'commit-a' };

test('gallery waits for the requested wall binding before opening a custom controller', async () => {
    const { client, state } = fakeClient((message) => {
        assert.equal(message.wallId, 'wall-a');
        return true;
    });
    let settled = false;
    const pending = bindGalleryWallAndWait(client, target).then(() => {
        settled = true;
    });
    state.onChange!({ wallId: 'wall-a', bound: true, projectId: 'project-a', commitId: 'older' });
    await Promise.resolve();
    assert.equal(settled, false);
    state.onChange!({
        wallId: 'wall-a',
        bound: true,
        projectId: 'project-a',
        commitId: 'commit-a'
    });
    await pending;
    assert.equal(state.subscribed, 0);
});

// GAL-20: the server answers a bind it refused, and the Gallery says why at once.
test('gallery reports the server’s reason as soon as a bind is refused', async () => {
    let requestId = '';
    const { client, state } = fakeClient((message) => {
        requestId = message.requestId;
        return true;
    });
    const pending = bindGalleryWallAndWait(client, target, 60_000);
    assert.ok(requestId);
    // Another request's answer is not this one's.
    state.onResult!({ requestId: 'other', wallId: 'wall-a', ok: false, reason: 'signage_owned' });
    state.onResult!({ requestId, wallId: 'wall-a', ok: false, reason: 'layout_mismatch' });
    await assert.rejects(
        pending,
        (error) => error instanceof BindWallRefused && error.reason === 'layout_mismatch'
    );
    assert.equal(state.subscribed, 0);
});

test('every refusal reads "Nothing changed, because …"', () => {
    assert.equal(
        bindFailureMessage('layout_mismatch', { columns: 16, rows: 4 }),
        'Nothing changed, because this display needs a 16 × 4 presentation.'
    );
    assert.equal(
        bindFailureMessage('signage_owned'),
        'Nothing changed, because signage runs on this display.'
    );
    assert.equal(
        bindFailureMessage('stale_binding'),
        'Nothing changed, because this release changed. Try again.'
    );
    assert.equal(bindFailureMessage(null), 'Nothing changed, because the display did not respond.');
});

test('gallery reports a bind that was not sent to its socket', async () => {
    const { client, state } = fakeClient(() => false);
    await assert.rejects(bindGalleryWallAndWait(client, target), /Gallery connection is not ready/);
    assert.equal(state.subscribed, 0);
});

test('gallery waits for confirmation when sendJSON returns no status', async () => {
    // A socket that does not say whether it sent is not a refusal: the bind still lands.
    const { client, state } = fakeClient(() => {});
    const pending = bindGalleryWallAndWait(client, target, 60_000);
    state.onChange!({
        wallId: 'wall-a',
        bound: true,
        projectId: 'project-a',
        commitId: 'commit-a'
    });
    await pending;
    assert.equal(state.subscribed, 0);
});

test('gallery stops waiting when the server never answers', async () => {
    for (const send of [() => {}, () => true]) {
        const { client, state } = fakeClient(send);
        await assert.rejects(
            bindGalleryWallAndWait(client, target, 1),
            (error) => error instanceof BindWallRefused && error.reason === null
        );
        assert.equal(state.subscribed, 0);
    }
});

// Flow review #12: a second Gallery waits for the Gallery presenting on the wall to answer.
test('a Gallery waits through the room’s window and says when it kept the wall', async () => {
    let requestId = '';
    const { client, state } = fakeClient((message) => {
        requestId = message.requestId;
        return true;
    });
    const pending = bindGalleryWallAndWait(client, target, 5);
    state.onOverride!({
        type: 'bind_override_pending',
        requestId,
        remainingMs: 50,
        approver: 'room'
    });
    // Past the plain acknowledgement timeout, it is still waiting for the room.
    await new Promise((resolve) => setTimeout(resolve, 20));
    state.onOverride!({ type: 'bind_override_result', requestId, allow: false, reason: 'denied' });
    await assert.rejects(
        pending,
        (error) => error instanceof BindWallRefused && error.reason === 'room_kept'
    );
    assert.equal(state.subscribed, 0);
    assert.equal(
        bindFailureMessage('room_kept'),
        'Nothing changed, because the Gallery presenting on this display kept it.'
    );
});

// GAL-66, decision 112: on a signage display the Gallery waits for an operator, and says so.
test('a Gallery waits for an operator on a signage display and says how it ended', async () => {
    for (const [reason, failure, message] of [
        ['denied', 'operator_declined', 'an operator declined. The loop keeps playing'],
        [
            'timeout',
            'operator_no_answer',
            'no operator answered within 30 minutes. The loop keeps playing'
        ]
    ] as const) {
        let requestId = '';
        const { client, state } = fakeClient((sent) => {
            requestId = sent.requestId;
            return true;
        });
        const waits: BindWait[] = [];
        const pending = bindGalleryWallAndWait(client, target, 5, (wait) => waits.push(wait));
        state.onOverride!({
            type: 'bind_override_pending',
            requestId,
            remainingMs: 50,
            approver: 'operator',
            loopName: 'Lobby'
        });
        assert.deepEqual(
            waits.map(({ approver, remainingMs, loopName }) => ({
                approver,
                remainingMs,
                loopName
            })),
            [{ approver: 'operator', remainingMs: 50, loopName: 'Lobby' }]
        );
        assert.equal(
            operatorWaitMessage(waits[0]),
            'Waiting for an operator to approve. The Lobby loop keeps playing until then; your request waits up to 30 minutes.'
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        state.onOverride!({ type: 'bind_override_result', requestId, allow: false, reason });
        await assert.rejects(
            pending,
            (error) => error instanceof BindWallRefused && error.reason === failure
        );
        assert.equal(bindFailureMessage(failure), `Nothing changed, because ${message}.`);
        assert.equal(state.subscribed, 0);
    }
});

// Decision 112: the Gallery cancels its own waiting request; a cancel is not a newer request.
test('a Gallery cancels its waiting request and says it did', async () => {
    const sent: { type?: string; requestId: string; wallId: string }[] = [];
    const { client, state } = fakeClient((message) => {
        sent.push(message);
        return true;
    });
    let wait: BindWait | undefined;
    const pending = bindGalleryWallAndWait(client, target, 5, (w) => (wait = w));
    const requestId = sent[0].requestId;
    state.onOverride!({
        type: 'bind_override_pending',
        requestId,
        remainingMs: 50,
        approver: 'operator'
    });
    wait!.cancel();
    assert.deepEqual(sent[1], { type: 'withdraw_bind_request', requestId, wallId: 'wall-a' });
    state.onOverride!({
        type: 'bind_override_result',
        requestId,
        allow: false,
        reason: 'withdrawn'
    });
    await assert.rejects(
        pending,
        (error) => error instanceof BindWallRefused && error.reason === 'cancelled'
    );
    assert.equal(
        bindFailureMessage('cancelled'),
        'Nothing changed, because you cancelled the request.'
    );
});
