import type { Motion } from '@repo/db/slide-schema';
export { motionSchema, type Motion } from '@repo/db/slide-schema';

export const entrance: Motion = {
    easing: 'smooth',
    repeat: false,
    frames: [
        { at: 0, dx: 0, dy: 80, turn: 0, opacity: 0 },
        { at: 1000, dx: 0, dy: 0, turn: 0, opacity: 1 }
    ]
};
export function poseAt(track: Motion, elapsed: number) {
    const { frames } = track;
    const end = frames[frames.length - 1];
    const t = Math.max(0, elapsed);
    const phase = track.repeat ? t % end.at : t;
    if (phase >= end.at) return end;
    const i = frames.findIndex((f) => f.at > phase);
    const a = frames[i - 1],
        b = frames[i];
    const u = (phase - a.at) / (b.at - a.at);
    const k = track.easing === 'linear' ? u : u * u * (3 - 2 * u);
    const mix = (x: number, y: number) => x + (y - x) * k;
    return {
        dx: mix(a.dx, b.dx),
        dy: mix(a.dy, b.dy),
        turn: mix(a.turn, b.turn),
        opacity: mix(a.opacity, b.opacity)
    };
}
