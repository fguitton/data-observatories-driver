import { expect, test } from 'bun:test';

import {
    timingPong,
    probeLease,
    probeActive,
    frameStats,
    timingPacket,
    readTiming,
    type TimingSample
} from './timingProbe';
test('silent collection uses a launch-scoped lease and bounded samples tied to this run', () => {
    const view = new DataView(timingPong(new ArrayBuffer(25), 'demo', 5000, false));
    expect(view.getUint8(33)).toBe(0);
    expect(probeLease(view, 'demo', 1000)).toBe(4000);
    expect(probeLease(view, 'another', 1000)).toBe(0);
    const packet = new DataView(
        timingPacket(5000, {
            frames: 119,
            p95: 16.67,
            max: 33.3,
            timedBatches: 10,
            lateBatches: 3
        } as TimingSample)
    );
    const first = readTiming(packet, 5000, 1000);
    expect(first).toMatchObject({
        frames: 119,
        p95: 16.7,
        max: 33.3,
        lateBatches: 3,
        received: 1000
    });
    expect(readTiming(packet, 5000, 1030, first)).toBeUndefined();
    expect(readTiming(packet, 5000, 3000, first)).toBeDefined();
    expect(readTiming(packet, 5000, 5000)).toBeUndefined();
    expect(readTiming(packet, 5100, 1500)).toBeUndefined();
    expect(readTiming(new DataView(packet.buffer, 0, 12), 5000, 1500)).toBeUndefined();
});
test('overlay requires a live grant for the current launch', () => {
    const wall = { launchId: 'a', timingProbe: { launch: 'a', until: 301000 } };
    expect(probeActive(null, 1000)).toBe(false);
    expect(probeActive({ launchId: 'a' }, 1000)).toBe(false);
    expect(probeActive(wall, 1000)).toBe(true);
    expect(probeActive(wall, 301000)).toBe(false);
    expect(probeActive({ ...wall, launchId: 'b' }, 1000)).toBe(false);
    expect(probeActive({ ...wall, timingProbe: null }, 1000)).toBe(false);
});
test('tail gaps remain visible when most frames meet budget', () => {
    expect(frameStats([...Array(19).fill(16), 120])).toEqual({ p95: 16, max: 120 });
});

test('the probe fails closed after a launch change and cannot outlive its deadline', () => {
    const base = new ArrayBuffer(25);
    const view = new DataView(timingPong(base, 'a', 10000));
    expect(probeLease(view, 'a', 0)).toBe(4500);
    expect(probeLease(view, 'a', 9500)).toBe(500);
    expect(probeLease(view, 'a', 10000)).toBe(0);
    expect(probeLease(view, 'b', 0)).toBe(0);
    expect(probeLease(new DataView(base), 'a', 0)).toBe(0);
});
