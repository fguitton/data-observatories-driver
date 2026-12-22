import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { getCluster } from '../cluster/access';
import type { Relay } from '../cluster/protocol';

const pending = new Map<string, (peer: string, count: number) => void>();
export async function rebootAcrossGateways(
    local: NonNullable<typeof process.__REBOOT_WALL__>,
    wallId: string,
    node?: { c: number; r: number },
    cluster = getCluster()
) {
    let sent = local(wallId, node);
    if (!cluster) return sent;
    const { members, boot } = cluster.status();
    const waiting = new Set(members.map((m) => m.boot));
    waiting.delete(boot);
    if (!waiting.size) return sent;
    const request = randomUUID();
    return new Promise<number>((resolve) => {
        const finish = () => {
            clearTimeout(timer);
            pending.delete(request);
            resolve(sent);
        };
        const timer = setTimeout(finish, 1500);
        pending.set(request, (peer, count) => {
            if (!waiting.delete(peer)) return;
            sent += count;
            if (!waiting.size) finish();
        });
        cluster.relay({ kind: 'wall_reboot', request, wallId, node });
    });
}

/** How long screens show their number (OPS-19), and how long Vizzy waits for their replies. */
export const IDENTIFY_MS = 30_000;
export const IDENTIFY_REPLY_MS = 2_000;
type Position = { c: number; r: number };
/** Identify requests waiting for replies on this gateway: the wall and where a reply goes. */
const identifying = new Map<string, { wallId: string; reply: (screen: Position) => void }>();

/** A screen of `wallId` answered Identify `request` from this gateway. */
export function identified(request: string, wallId: string, screen: Position) {
    const waiting = identifying.get(request);
    if (waiting?.wallId === wallId) waiting.reply(screen);
}

/**
 * Shows each screen's number on a wall, or one screen, on every gateway, and collects which
 * screens answered within `IDENTIFY_REPLY_MS` (fewer once all `expected` did). `until` 0 clears
 * the numbers; nothing is collected then.
 */
export async function identifyAcrossGateways(
    local: NonNullable<typeof process.__IDENTIFY_WALL__>,
    wallId: string,
    {
        columns,
        node,
        until,
        expected
    }: { columns: number; node?: Position; until: number; expected: number },
    cluster = getCluster(),
    wait = IDENTIFY_REPLY_MS
) {
    const request = randomUUID();
    const replied = new Map<string, Position>();
    const all = Promise.withResolvers<void>();
    if (until)
        identifying.set(request, {
            wallId,
            reply: (screen) => {
                replied.set(`${screen.c}:${screen.r}`, screen);
                if (replied.size >= expected) all.resolve();
            }
        });
    local(wallId, { request, until, columns, node });
    cluster?.relay({ kind: 'wall_identify', request, wallId, until, columns, node });
    if (until) await Promise.race([all.promise, sleep(wait)]);
    identifying.delete(request);
    return [...replied.values()];
}

export function receiveControl(
    event: Extract<
        Relay,
        {
            kind:
                | 'device_control'
                | 'wall_reboot'
                | 'wall_reboot_result'
                | 'wall_identify'
                | 'wall_identify_reply';
        }
    >,
    from: string
) {
    switch (event.kind) {
        case 'device_control':
            if (event.action === 'disconnect')
                process.__DISCONNECT_DEVICE__?.(event.deviceId, event.publicKey, true);
            else process.__REBOOT_DEVICE__?.(event.deviceId, event.publicKey, true);
            return;
        case 'wall_reboot_result':
            pending.get(event.request)?.(from, event.sent);
            return;
        case 'wall_reboot': {
            const sent = process.__REBOOT_WALL__?.(event.wallId, event.node) ?? 0;
            getCluster()?.relay({ kind: 'wall_reboot_result', request: event.request, sent }, from);
            return;
        }
        case 'wall_identify': {
            const { request, wallId, until, columns, node } = event;
            // This gateway's screens answer here; each answer goes back to the asking gateway.
            if (until) {
                identifying.set(request, {
                    wallId,
                    reply: (screen) =>
                        getCluster()?.relay(
                            { kind: 'wall_identify_reply', request, ...screen },
                            from
                        )
                });
                setTimeout(() => identifying.delete(request), IDENTIFY_REPLY_MS);
            }
            process.__IDENTIFY_WALL__?.(wallId, { request, until, columns, node });
            return;
        }
        case 'wall_identify_reply': {
            const waiting = identifying.get(event.request);
            waiting?.reply({ c: event.c, r: event.r });
        }
    }
}
