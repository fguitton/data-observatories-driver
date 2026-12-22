export type ProbeWall = {
    launchId?: string | null;
    timingProbe?: { launch: string; until: number } | null;
};
export function probeActive(wall: ProbeWall | null, now: number) {
    const probe = wall?.timingProbe;
    return (
        !!probe &&
        !!wall?.launchId &&
        probe.launch === wall.launchId &&
        probe.until > now &&
        probe.until - now <= 300000
    );
}
export function frameStats(frames: number[]) {
    if (!frames.length) return { p95: 0, max: 0 };
    const ordered = [...frames].sort((a, b) => a - b);
    return { p95: ordered[Math.ceil(ordered.length * 0.95) - 1], max: ordered.at(-1)! };
}

// The first 25 bytes remain the standard pong for existing clients.
export function timingPong(base: ArrayBuffer, launch: string, until: number, overlay = true) {
    // A NUL prefix makes a quiet grant fail closed on older overlay-only clients.
    const bytes = new TextEncoder().encode(overlay ? launch : '\0' + launch);
    const data = new Uint8Array(33 + bytes.length);
    data.set(new Uint8Array(base));
    new DataView(data.buffer).setFloat64(25, until, true);
    data.set(bytes, 33);
    return data.buffer;
}
export function probeLease(view: DataView, launch: string | undefined, now: number) {
    if (!launch || view.byteLength <= 33) return 0;
    const grant = new TextDecoder().decode(
        new Uint8Array(view.buffer, view.byteOffset + 33, view.byteLength - 33)
    );
    const remaining = view.getFloat64(25, true) - now;
    return (launch === grant || '\0' + launch === grant) && remaining > 0 && remaining <= 300000
        ? Math.min(4500, remaining)
        : 0;
}

export const TIMING_SAMPLE = 0x29;
export const sampleKeys = [
    'frames',
    'p95',
    'max',
    'peak',
    'mediaError',
    'mediaSamples',
    'playhead',
    'candidateBytes',
    'fullBytes',
    'loads',
    'maxLoadMs',
    'timedBatches',
    'lateBatches',
    'maxLateMs',
    'swaps',
    'missed',
    'videos',
    'buffering',
    'dropped',
    'records',
    'misses',
    'ghosts',
    'divergent',
    'lateLoads',
    'unreadyFrames'
] as const;
export type TimingSample = Record<(typeof sampleKeys)[number], number>;
export type ScreenTiming = TimingSample & { until: number; received: number };
// Frame p95 and max are in tenths of a millisecond. No client-supplied identity.
const sampleSize = 9 + 4 * sampleKeys.length;
export function timingPacket(until: number, sample: TimingSample) {
    const packet = new DataView(new ArrayBuffer(sampleSize));
    packet.setUint8(0, TIMING_SAMPLE);
    packet.setFloat64(1, until, true);
    sampleKeys.forEach((key, i) => {
        const scale = key === 'p95' || key === 'max' ? 10 : 1;
        packet.setUint32(
            9 + 4 * i,
            Math.min(0xffffffff, Math.max(0, Math.round(sample[key] * scale))),
            true
        );
    });
    return packet.buffer;
}
export function readTiming(
    view: DataView,
    until: number,
    now: number,
    previous?: ScreenTiming
): ScreenTiming | undefined {
    if (
        view.byteLength !== sampleSize ||
        view.getUint8(0) !== TIMING_SAMPLE ||
        until <= now ||
        view.getFloat64(1, true) !== until ||
        (previous?.until === until && now - previous.received < 750)
    )
        return;
    const result = { until, received: now } as ScreenTiming;
    sampleKeys.forEach((key, i) => {
        result[key] = view.getUint32(9 + 4 * i, true) / (key === 'p95' || key === 'max' ? 10 : 1);
    });
    if (
        !result.frames ||
        result.frames > 4096 ||
        result.max < result.p95 ||
        result.max > 300000 ||
        result.lateBatches > result.timedBatches ||
        result.buffering > result.videos
    )
        return;
    return result;
}
