import { expect, test } from 'bun:test';

import type { Relay } from '../cluster/protocol';
import {
    identified,
    identifyAcrossGateways,
    rebootAcrossGateways,
    receiveControl
} from './bus.control';

test('wall reboot includes remote screens once per gateway and preserves node selection', async () => {
    const node = { c: 1, r: 0 };
    const cluster = {
        status: () => ({ boot: 'self', members: ['self', 'a', 'b'].map((boot) => ({ boot })) }),
        relay: (event: Relay) => {
            if (event.kind !== 'wall_reboot') throw Error('unexpected relay');
            expect(event.node).toEqual(node);
            for (const peer of ['self', 'a', 'a', 'b'])
                receiveControl(
                    { kind: 'wall_reboot_result', request: event.request, sent: 1 },
                    peer
                );
        }
    };
    expect(
        await rebootAcrossGateways(
            () => 0,
            'dual',
            node,
            cluster as unknown as Parameters<typeof rebootAcrossGateways>[3]
        )
    ).toBe(2);
});

test('Identify collects the screens that answered on every gateway, from their own wall only', async () => {
    let request = '';
    const local: NonNullable<typeof process.__IDENTIFY_WALL__> = (wallId, identify) => {
        expect(wallId).toBe('lab');
        expect(identify).toMatchObject({ until: 99, columns: 4 });
        request = identify.request;
        // A screen of another wall cannot answer for this one; this wall's screen 1 does.
        identified(request, 'lobby', { c: 3, r: 0 });
        identified(request, 'lab', { c: 0, r: 0 });
        return 1;
    };
    const cluster = {
        relay: (event: Relay) => {
            if (event.kind !== 'wall_identify') throw Error('unexpected relay');
            expect(event.request).toBe(request);
            // Another gateway's screen 2 answers through it.
            receiveControl({ kind: 'wall_identify_reply', request, c: 1, r: 0 }, 'a');
        }
    };
    const started = Date.now();
    const replied = await identifyAcrossGateways(
        local,
        'lab',
        { columns: 4, until: 99, expected: 2 },
        cluster as unknown as Parameters<typeof identifyAcrossGateways>[3],
        5000
    );
    expect(replied).toEqual([
        { c: 0, r: 0 },
        { c: 1, r: 0 }
    ]);
    // Every expected screen answered, so it did not wait out the reply time.
    expect(Date.now() - started).toBeLessThan(1000);
    // A late answer after the request ended changes nothing.
    identified(request, 'lab', { c: 2, r: 0 });
    // Screens that stay silent are left out once the reply time is up.
    const partial = await identifyAcrossGateways(
        () => 0,
        'lab',
        { columns: 4, until: 99, expected: 8 },
        undefined,
        50
    );
    expect(partial).toEqual([]);
});
