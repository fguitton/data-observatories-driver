'use client';

import type { StageLayout } from '@repo/db/schema';
import { useEffect, useRef } from 'react';

import { BACKGROUND_T_SPEED, BACKGROUND_TICK_MS } from '~/lib/backgroundNoise';
import { paintBuiltIn } from '~/lib/builtInBackgrounds';
import { backgroundSample } from '~/lib/playbackTiming';
import type { BuiltInBackground } from '~/lib/types';
import type { PaintRequest } from '~/lib/wallBackground.worker';

interface WallBackgroundCanvasProps {
    capture?: boolean;
    background: BuiltInBackground;
    col: number;
    row: number;
    getNow: (frame: number) => number;
    layout: StageLayout;
}

/** A slide's built-in background, live on one wall screen (decision 88). */
export function WallBackgroundCanvas({
    capture,
    background,
    col,
    row,
    getNow,
    layout
}: WallBackgroundCanvasProps) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const getNowRef = useRef(getNow);
    useEffect(() => {
        getNowRef.current = getNow;
    }, [getNow]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const position = (at: number) => ({
            col,
            row,
            columns: 1,
            rows: 1,
            t: (at / 1000) * BACKGROUND_T_SPEED * background.speedFactor
        });
        const draw = (at: number) => paintBuiltIn(canvas, background, position(at), layout);
        if (background.style === 'solid' || background.speedFactor === 0) {
            draw(0);
            return;
        }

        const fast = background.style !== 'i-pattern';
        const speed = Math.max(background.speedFactor, 0.1);
        const fallbackTick = fast
            ? Math.max(50, 90 / speed)
            : Math.max(200, BACKGROUND_TICK_MS / speed);
        if (capture) {
            draw(
                backgroundSample(
                    getNowRef.current(performance.now()),
                    fast ? 1000 / 30 : fallbackTick
                )
            );
            return;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        let worker: Worker | undefined;
        let pending: number | undefined;
        let ready: { slot: number; image: ImageBitmap } | undefined;
        let displayed = -Infinity;
        let deadline = 0;
        let id = 0;
        const stop = () => {
            worker?.terminate();
            worker = undefined;
            ready?.image.close();
            ready = undefined;
            pending = undefined;
            displayed = -Infinity;
        };
        if (typeof OffscreenCanvas !== 'undefined' && typeof Worker !== 'undefined') {
            try {
                worker = new Worker(new URL('../lib/wallBackground.worker.ts', import.meta.url), {
                    type: 'module'
                });
                worker.onerror = stop;
                worker.onmessageerror = stop;
                worker.onmessage = ({ data }: MessageEvent<ImageBitmap>) => {
                    if (pending === undefined) return data.close();
                    ready = { slot: pending, image: data };
                    pending = undefined;
                };
            } catch {
                stop();
            }
        }

        // Prepare one frame ahead. The wall clock decides when to show it, never
        // worker completion time. Skip missed slots without building a paint queue.
        const paint = (frame: number) => {
            const now = getNowRef.current(frame);
            if (pending !== undefined && frame > deadline) stop();
            if (worker) {
                const tick = fast
                    ? 1000 / 30
                    : Math.max(1000 / 30, Math.min(250, 1000 / (12 * speed)));
                const slot = Math.floor(now / tick);
                if (ready && ready.slot > slot + 1) {
                    ready.image.close();
                    ready = undefined;
                }
                if (ready && ready.slot <= slot) {
                    ctx.globalCompositeOperation = 'copy';
                    ctx.drawImage(ready.image, 0, 0);
                    ready.image.close();
                    displayed = ready.slot;
                    ready = undefined;
                }
                if (!ready && pending === undefined) {
                    pending = displayed === -Infinity ? slot : slot + 1;
                    deadline = frame + 5000;
                    try {
                        worker.postMessage({
                            background,
                            position: position(pending * tick),
                            layout
                        } satisfies PaintRequest);
                    } catch {
                        stop();
                    }
                }
            }
            if (!worker) {
                const slot = Math.floor(now / fallbackTick);
                if (slot !== displayed) {
                    ctx.globalCompositeOperation = 'source-over';
                    draw(slot * fallbackTick);
                    displayed = slot;
                }
            }
            id = requestAnimationFrame(paint);
        };
        paint(performance.now());
        return () => {
            cancelAnimationFrame(id);
            stop();
        };
    }, [background, col, row, layout, capture]);

    return (
        <canvas
            ref={canvasRef}
            width={layout.screenWidth}
            height={layout.screenHeight}
            style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: `${layout.screenWidth}px`,
                height: `${layout.screenHeight}px`,
                zIndex: 0,
                imageRendering: 'auto',
                pointerEvents: 'none'
            }}
        />
    );
}
