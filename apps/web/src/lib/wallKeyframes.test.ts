import { test, expect } from 'bun:test';

import { entrance } from './motion';
import { wallKeyframes, WallKeyframes } from './wallKeyframes';

const base = { cx: 2000, cy: 200, width: 100, height: 60, rotation: 20, scaleX: -1, scaleY: 2 };
const viewport = { x: 1920, y: 0 };
test('native offsets preserve wall space, original turns and non-uniform key times', () => {
    const frames = wallKeyframes(
        {
            ...entrance,
            frames: [
                entrance.frames[0],
                { ...entrance.frames[0], turn: 720, at: 200 },
                entrance.frames[1]
            ]
        },
        base,
        viewport
    );
    expect(frames.map((f) => f.offset)).toEqual([0, 0.2, 1]);
    expect(frames[1].transform).toBe('translate3d(30px, 250px, 0) rotate(740deg) scale(-1, 2)');
    expect(frames[2].opacity).toBe(1);
});
test('native tracks join a shared epoch, correct drift and cancel on drag or unmount', () => {
    const manager = new WallKeyframes(viewport);
    let created = 0,
        cancelled = 0;
    const animation = {
        startTime: 0,
        cancel() {
            cancelled++;
        }
    };
    const el = {
        isConnected: true,
        animate() {
            created++;
            return animation;
        }
    } as unknown as HTMLElement;
    expect(manager.play(el, entrance, base, 600, 350)).toBe(true);
    expect(animation.startTime).toBe(250);
    manager.sync(700, 451);
    expect(animation.startTime).toBe(250);
    manager.sync(800, 560);
    expect(animation.startTime).toBe(240);
    manager.play(el, entrance, base, 820, 580);
    expect(created).toBe(1);
    manager.stop(el);
    expect(cancelled).toBe(1);
    manager.play(el, entrance, { ...base, cx: 1400 }, 900, 660);
    expect(created).toBe(2);
    manager.dispose();
    expect(cancelled).toBe(2);
    expect(manager.play({} as HTMLElement, entrance, base, 0, 0)).toBe(false);
});
