import { expect, test } from 'bun:test';

import { activeVideo, WallVideoLoop } from './wallVideoLoop';

function fixture() {
    function player(hidden: boolean) {
        return {
            src: hidden ? '' : 'clip.mp4',
            hidden,
            loop: !hidden,
            duration: 4,
            currentTime: hidden ? 0 : 3.5,
            readyState: hidden ? 0 : 4,
            seeking: false,
            ended: false,
            error: false,
            paused: hidden,
            pause() {
                this.paused = true;
            },
            hasAttribute() {
                return Boolean(this.src);
            },
            removeAttribute() {
                this.src = '';
            },
            load() {
                this.readyState = 0;
            }
        };
    }
    const a = player(false),
        b = player(true);
    const host = {
        dataset: { wallLoop: '' },
        querySelector: (selector: string) =>
            [a, b].find((v) => v.hidden === (selector === 'video[hidden]'))
    } as unknown as HTMLElement;
    const layer = {
        el: host,
        type: 'video',
        visible: true,
        duration: 0,
        loop: true,
        playback: { status: 'playing', anchorServerTime: 1000, anchorMediaTime: 0 }
    } as ConstructorParameters<typeof WallVideoLoop>[0];
    return { a, b, host, layer, loop: new WallVideoLoop(layer, host) };
}

test('waits for the shared deadline, survives a clock rebase and reuses the previous player', () => {
    const { a, b, host, layer, loop } = fixture();
    expect(loop.advance(3999)).toBe(false);
    expect(b.src).toBe('');
    loop.advance(4000);
    expect(b.src).toBe(a.src);
    expect(a.loop).toBe(true);
    b.readyState = 3;
    expect(loop.advance(4999)).toBe(false);
    expect(a.loop).toBe(false);
    expect(activeVideo(host) as unknown).toBe(a);
    layer.playback.anchorServerTime = 5002;
    layer.playback.anchorMediaTime = 0.002;
    expect(loop.advance(5008)).toBe(true);
    expect(activeVideo(host) as unknown).toBe(b);
    expect(a.paused).toBe(true);
    loop.advance(8100);
    expect(a.currentTime).toBe(0);
    expect(loop.advance(9001)).toBe(true);
    expect(loop.summary()).toContain('swaps 2 · missed 0');
    expect(activeVideo(host) as unknown).toBe(a);
});

test('buffering or seeking leaves the native player in charge', () => {
    const { a, b, loop } = fixture();
    loop.advance(4200);
    b.readyState = 4;
    b.seeking = true;
    loop.advance(4900);
    expect(a.loop).toBe(true);
    expect(loop.advance(5000)).toBe(false);
    expect(loop.summary()).toContain('swaps 0 · missed 1');
    expect(a.hidden).toBe(false);
});

test('a seek invalidates the pending swap and a suspended screen recovers an ended player', () => {
    const { a, b, layer, loop } = fixture();
    loop.advance(4200);
    b.readyState = 4;
    loop.advance(4900);
    layer.playback.anchorServerTime = 5000;
    layer.playback.anchorMediaTime = 1;
    expect(loop.advance(5001)).toBe(false);
    expect(a.loop).toBe(true);
    loop.advance(7500);
    a.ended = true;
    expect(loop.advance(8300)).toBe(true);
    expect(a.hidden).toBe(false);
    expect(a.currentTime).toBeCloseTo(0.3);
    expect(a.loop).toBe(true);
});

test('pause, removal and standby failure release resources without retrying a failed source', () => {
    for (const reason of ['pause', 'remove', 'error']) {
        const { a, b, layer, loop } = fixture();
        loop.advance(4400);
        b.readyState = 4;
        loop.advance(4600);
        expect(loop.valid()).toBe(true);
        if (reason === 'pause') layer.playback.status = 'paused';
        else if (reason === 'remove') layer.el = {} as HTMLElement;
        else b.error = true;
        expect(loop.valid()).toBe(false);
        loop.release();
        expect(a.loop).toBe(true);
        expect(b.src).toBe('');
        expect(WallVideoLoop.eligible(layer)).toBe(false);
    }
});
