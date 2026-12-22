import type { TimingArchive } from '~/server/timingArchive';

import { observedGrid, wallGeometry } from './wallGeometry';

type Page = Awaited<ReturnType<TimingArchive['page']>>;
/** Use local aliases so recordings cannot be used to track a device or gateway across runs. */
function alias(ids: Map<string, number>, key: string) {
    if (!ids.has(key)) ids.set(key, ids.size + 1);
    return ids.get(key)!;
}
export async function timingExport(fetchPage: (after?: string) => Promise<Page>) {
    const connections = new Map<string, number>(),
        gateways = new Map<string, number>();
    const samples: number[][] = [];
    let page = await fetchPage();
    const { header } = page;
    for (;;) {
        for (const { gateway, rows } of page.batches) {
            for (const [received, col, row, connection, ...metrics] of rows) {
                samples.push([
                    received,
                    col,
                    row,
                    alias(connections, connection),
                    ...metrics,
                    alias(gateways, gateway)
                ]);
            }
        }
        if (!page.next) break;
        page = await fetchPage(page.next);
    }
    samples.sort((a, b) => a[0] - b[0] || a[2] - b[2] || a[1] - b[1]);
    const coverage = new Map<
        string,
        { col: number; row: number; count: number; first: number; last: number; maxGapMs: number }
    >();
    for (const [at, col, row] of samples) {
        const key = col + ':' + row;
        const stats = coverage.get(key) ?? { col, row, count: 0, first: at, last: at, maxGapMs: 0 };
        stats.count++;
        stats.maxGapMs = Math.max(stats.maxGapMs, at - stats.last);
        stats.last = at;
        coverage.set(key, stats);
    }
    const screens = Array.from(coverage.values()).sort((a, b) => a.row - b.row || a.col - b.col);
    const observed = observedGrid(screens);
    const layout = header.layout ?? wallGeometry({ observedLayout: observed });
    return {
        format: 'vizzy-wall-timing',
        ...header,
        layout,
        layoutSource:
            header.layoutSource === 'unknown' && observed ? 'observed' : header.layoutSource,
        expectedPositions: layout ? layout.columns * layout.rows : null,
        reportingPositions: screens.length,
        sampleCount: samples.length,
        screens,
        units: 'Unix milliseconds for timestamps. Durations and playhead in ms. Zero-based col and row. Each sample covers about 2 seconds. Counts may reset on reconnect or clip change.',
        fields: [...header.fields, 'gateway'],
        samples
    };
}
