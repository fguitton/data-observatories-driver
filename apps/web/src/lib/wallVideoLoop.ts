import type { LayerWithWallEngineState } from './types';

type VideoLayer = Extract<LayerWithWallEngineState, { type: 'video' }>;
const failedStandbys = new WeakSet<HTMLElement>();

export function activeVideo(el?: HTMLElement) {
    if (el?.dataset?.wallLoop !== undefined)
        return el.querySelector<HTMLVideoElement>('video:not([hidden])');
    return el as HTMLVideoElement | undefined;
}

// One muted standby per display. Decode frame zero before the deadline instead
// of making each screen seek independently as it reaches the end of the file.
export class WallVideoLoop {
    private boundary?: number;
    private swaps = 0;
    private missed = 0;
    summary() {
        return '  loop swaps ' + this.swaps + ' · missed ' + this.missed;
    }
    private front: HTMLVideoElement;
    private back: HTMLVideoElement;
    private host: HTMLElement;
    static eligible(layer: VideoLayer) {
        return (
            layer.visible &&
            layer.loop !== false &&
            layer.playback.status === 'playing' &&
            !(layer.duration > 0 && layer.duration < 1) &&
            layer.el?.dataset?.wallLoop !== undefined &&
            !failedStandbys.has(layer.el)
        );
    }
    constructor(
        readonly layer: VideoLayer,
        host: HTMLElement
    ) {
        this.host = host;
        this.front = activeVideo(host)!;
        this.back = host.querySelector<HTMLVideoElement>('video[hidden]')!;
    }

    valid() {
        const l = this.layer;
        return (
            l.el === this.host &&
            l.type === 'video' &&
            WallVideoLoop.eligible(l) &&
            !this.back.error
        );
    }

    release() {
        if (this.back.error) failedStandbys.add(this.host);
        this.front.loop = this.layer.loop ?? true;
        if (this.back.hasAttribute('src')) {
            this.back.pause();
            this.back.removeAttribute('src');
            this.back.load();
        }
    }

    advance(now: number) {
        const { anchorMediaTime, anchorServerTime } = this.layer.playback;
        const duration =
            this.layer.duration > 0 && Number.isFinite(this.layer.duration)
                ? this.layer.duration
                : this.front.duration;
        if (!Number.isFinite(duration) || duration < 1 || now < anchorServerTime) {
            this.boundary = undefined;
            if (!this.front.loop) this.front.loop = true;
            return false;
        }
        const period = duration * 1000;
        const phase = (anchorMediaTime * 1000 + now - anchorServerTime) % period;
        const until = period - phase;
        const pending = this.boundary;
        const ready =
            this.back.readyState >= 3 && !this.back.seeking && this.back.currentTime < 0.02;
        // A seek, a clock jump or a suspended tab invalidates the prepared handoff.
        // A periodic server rebase preserves the same boundary.
        const crossed =
            pending !== undefined && now >= pending && Math.abs(now - phase - pending) < 1;
        if (crossed && now - pending < 100 && ready) {
            this.swaps++;
            this.boundary = undefined;
            this.front.pause();
            this.front.hidden = true;
            this.back.hidden = false;
            this.back.playbackRate = 1;
            this.back.loop = true;
            [this.front, this.back] = [this.back, this.front];
            return true;
        }
        if (crossed) this.missed++;
        if (
            pending !== undefined &&
            !this.front.loop &&
            this.front.ended &&
            !this.front.seeking &&
            (now >= pending || !ready)
        ) {
            // A suspended tab can miss the swap after native looping was disabled.
            // Rejoin the current phase instead of leaving a stopped last frame.
            this.boundary = undefined;
            this.front.loop = true;
            this.front.currentTime = phase / 1000;
            return true;
        }
        if (until > Math.min(1000, period / 2)) {
            this.boundary = undefined;
            if (!this.front.loop) this.front.loop = true;
            return false;
        }
        if (this.boundary === undefined) {
            if (!this.back.hasAttribute('src')) {
                this.back.preload = 'auto';
                this.back.src = this.front.currentSrc || this.front.src;
            } else if (!this.back.seeking && this.back.currentTime !== 0) {
                this.back.currentTime = 0;
            }
        }
        this.boundary = now + until;
        // Leave native looping enabled unless the replacement is ready.
        if (this.front.loop === ready) this.front.loop = !ready;
        return false;
    }
}
