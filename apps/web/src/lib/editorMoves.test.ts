import { expect, test } from 'bun:test';

import { EditorMoves } from './editorMoves';
import { readPose } from './wallMotion';

test('a frame carries every selected layer once and never follows the final edit', () => {
    const oldRequest = globalThis.requestAnimationFrame;
    const oldCancel = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    globalThis.requestAnimationFrame = (cb) => {
        frames.set(++id, cb);
        return id;
    };
    globalThis.cancelAnimationFrame = (key) => {
        frames.delete(key);
    };
    try {
        const packets: DataView[] = [];
        const moves = new EditorMoves((packet) => packets.push(new DataView(packet)));
        const move = (id: number, x: number) => moves.queue(id, x, 20, 100, 200, 1, 2, 30);
        move(1, 42);
        move(2, 70);
        move(1, 43);
        expect(frames.size).toBe(1);
        frames.get(id)!(0);
        const view = packets[0];
        expect(view.byteLength).toBe(63);
        expect(view.getUint8(0)).toBe(5);
        expect(view.getUint16(1, true)).toBe(2);
        expect(view.getUint16(3, true)).toBe(1);
        expect(readPose(view, 5).cx).toBe(43);
        expect(view.getUint16(33, true)).toBe(2);
        expect(readPose(view, 35)).toEqual({
            cx: 70,
            cy: 20,
            width: 100,
            height: 200,
            scaleX: 1,
            scaleY: 2,
            rotation: 30
        });
        move(1, 55);
        move(2, 56);
        moves.discard(1);
        moves.flush();
        expect(frames.size).toBe(0);
        expect(packets[1].getUint16(3, true)).toBe(2);
        move(3, 65);
        moves.cancel();
        moves.flush();
        expect(packets).toHaveLength(2);
        expect(frames.size).toBe(0);
    } finally {
        globalThis.requestAnimationFrame = oldRequest;
        globalThis.cancelAnimationFrame = oldCancel;
    }
});
