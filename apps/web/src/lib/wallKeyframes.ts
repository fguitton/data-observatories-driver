import type { Pose } from './layerWindow';
import type { Motion } from './motion';

// Cubic Bézier with x(u)=u and y(u)=3u²−2u³ matches poseAt's smoothstep.
export function wallKeyframes(track: Motion, base: Pose, viewport: { x: number; y: number }) {
    const duration = track.frames.at(-1)!.at;
    const x = base.cx - base.width / 2 - viewport.x,
        y = base.cy - base.height / 2 - viewport.y;
    return track.frames.map((f) => ({
        offset: f.at / duration,
        easing:
            track.easing === 'linear' ? 'linear' : 'cubic-bezier(0.3333333333,0,0.6666666667,1)',
        opacity: f.opacity,
        transform: `translate3d(${x + f.dx}px, ${y + f.dy}px, 0) rotate(${base.rotation + f.turn}deg) scale(${base.scaleX}, ${base.scaleY})`
    }));
}

type Running = { track: Motion; base: Pose; animation: Animation; start: number };
// One timeline per surface. Browser animations use the same document time as rAF.
// Actual layer bounds are still sampled for culling and movement diagnostics.
export class WallKeyframes {
    private running = new Map<HTMLElement, Running>();
    private unsupported = new WeakSet<HTMLElement>();
    constructor(private viewport: { x: number; y: number }) {}
    stop(el: HTMLElement) {
        const entry = this.running.get(el);
        if (!entry) return;
        entry.animation.cancel();
        this.running.delete(el);
    }
    dispose() {
        for (const el of this.running.keys()) this.stop(el);
    }
    sync(frame: number, elapsed: number) {
        const start = frame - elapsed;
        for (const [el, entry] of this.running) {
            if (!el.isConnected) this.stop(el);
            else if (Math.abs(start - entry.start) > 5) {
                entry.animation.startTime = start;
                entry.start = start;
            }
        }
    }
    play(el: HTMLElement, track: Motion, base: Pose, frame: number, elapsed: number) {
        if (!el.animate || this.unsupported.has(el)) return false;
        const entry = this.running.get(el);
        if (entry?.track === track && entry.base === base) return true;
        this.stop(el);
        const start = frame - elapsed;
        let animation: Animation | undefined;
        try {
            animation = el.animate(wallKeyframes(track, base, this.viewport), {
                duration: track.frames.at(-1)!.at,
                iterations: track.repeat ? Infinity : 1,
                fill: 'both'
            });
            animation.startTime = start;
            this.running.set(el, { animation, start, track, base });
            return true;
        } catch {
            animation?.cancel();
            this.unsupported.add(el);
            return false;
        }
    }
}
