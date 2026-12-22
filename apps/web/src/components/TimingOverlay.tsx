import { useEffect, useState, useRef } from 'react';

import { frameStats } from '~/lib/timingProbe';
import type { WallEngine } from '~/lib/wallEngine';
import { activeVideo } from '~/lib/wallVideoLoop';

export function TimingOverlay({
    previewing,
    engine,
    col,
    row
}: {
    previewing: boolean;
    engine: WallEngine;
    col: number;
    row: number;
}) {
    const [session, set] = useState(0);
    const visible = !!session && engine.timingVisible;
    const output = useRef<HTMLOutputElement>(null);
    useEffect(() => {
        const timer = setInterval(() => set(engine.timingSession), 250);
        return () => clearInterval(timer);
    }, [engine]);
    useEffect(() => {
        if (!session) return;
        let id = 0,
            previous = 0,
            last = performance.now(),
            summary = '';
        const gaps: number[] = [];
        const frame = (time: number) => {
            if (engine.timingSession !== session) {
                set(engine.timingSession);
                return;
            }
            if (previous) gaps.push(time - previous);
            previous = time;
            if (time - last >= 2000) {
                const { p95, max } = frameStats(gaps);
                const players: HTMLVideoElement[] = [];
                for (const layer of engine.layers.values()) {
                    if (layer.type !== 'video' || !layer.visible) continue;
                    const player = activeVideo(layer.el);
                    if (player) players.push(player);
                }
                engine.reportTiming(gaps.length, p95, max, players);
                const videos = players.map(
                    (v) => v.currentTime.toFixed(3) + (v.readyState < 3 ? ' buffering' : '')
                );
                summary =
                    'p95 ' +
                    p95.toFixed(1) +
                    ' ms  max ' +
                    max.toFixed(1) +
                    ' ms  ' +
                    videos.join(' ') +
                    engine.loopSummary +
                    ' ' +
                    (engine.spatialShadow?.summary() ?? '');
                gaps.length = 0;
                last = time;
            }
            if (output.current)
                output.current.textContent =
                    (previewing ? 'Studio preview · ' : '') +
                    'C' +
                    col +
                    ' R' +
                    row +
                    '  60 Hz reference ' +
                    Math.floor(engine.getServerTime() * 0.06) +
                    '  ' +
                    summary;
            id = requestAnimationFrame(frame);
        };
        id = requestAnimationFrame(frame);
        return () => cancelAnimationFrame(id);
    }, [engine, col, row, session, previewing]);
    return visible ? (
        <output
            aria-live="off"
            ref={output}
            className="pointer-events-none absolute top-4 left-4 z-[1000001] bg-black/90 px-[18px] py-[14px] font-mono text-[26px] whitespace-pre text-white"
        />
    ) : null;
}
