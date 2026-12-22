import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';

import { $adminWallTiming } from '~/server/admin.fns';

import { screenNumber } from './screens';

type Snapshot = NonNullable<Awaited<ReturnType<typeof $adminWallTiming>>>;
type Layout = { columns: number; rows: number };
export function WallTiming({
    wallId,
    until,
    geometry
}: {
    wallId: string;
    until: number;
    geometry: Layout | null;
}) {
    const query = useQuery({
        queryKey: ['screen-timing', wallId, until],
        queryFn: () => $adminWallTiming({ data: { wallId } }),
        refetchInterval: 2000,
        gcTime: 0,
        retry: false
    });
    if (query.isError) return <p role="alert">Couldn’t read timing. Retrying in a few seconds.</p>;
    if (query.isPending) return <p>Waiting for screen readings…</p>;
    if (query.data?.until !== until) return <p>This timing session has ended.</p>;
    return <TimingReadings data={query.data} geometry={geometry} />;
}

export function TimingReadings({ data, geometry }: { data: Snapshot; geometry: Layout | null }) {
    const [sort, setSort] = useState('screen');
    const table = useRef<HTMLDivElement>(null);
    const [selected, select] = useState<number>();
    const columns = geometry?.columns ?? data.screens.reduce((n, s) => Math.max(n, s.col + 1), 1);
    const positions = new Map<string, Snapshot['screens'][number]>();
    for (const screen of data.screens) {
        const key = screen.col + ':' + screen.row;
        const existing = positions.get(key);
        if (!existing || (screen.sample?.received ?? 0) > (existing.sample?.received ?? 0))
            positions.set(key, screen);
    }
    const observed = Array.from(positions.values());
    const total = geometry ? geometry.columns * geometry.rows : positions.size;
    const tiles = Array.from({ length: Math.min(total, 4096) }, (_, index) => {
        const c = index % columns,
            r = Math.floor(index / columns);
        const screen = geometry ? positions.get(c + ':' + r) : observed[index];
        const sample = screen?.sample;
        const age = sample ? Math.max(0, data.now - sample.received) : 0;
        const status = !screen
            ? data.complete
                ? 'Offline'
                : 'Unknown'
            : !sample
              ? 'Waiting'
              : age > 7000
                ? 'Stale'
                : '';
        const number = screenNumber({ c: screen?.col ?? c, r: screen?.row ?? r }, columns);
        return { number, status, s: status ? null : sample };
    });
    const rows = [...tiles];
    const active = rows.flatMap(({ s }) => (s ? [s] : []));
    if (sort !== 'screen') {
        const score = ({ s }: (typeof rows)[number]) =>
            !s ? -1 : sort === 'moves' ? s.maxLateMs : sort === 'video' ? s.mediaError : s.peak;
        rows.sort((a, b) => score(b) - score(a));
    }
    return (
        <div className="flex min-w-0 flex-col gap-3 text-sm tabular-nums">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <strong>
                    {active.length} of {total} screens reporting
                </strong>
                <label>
                    Order by{' '}
                    <select
                        className="rounded-md border bg-transparent px-2 py-1"
                        value={sort}
                        onChange={(e) => setSort(e.target.value)}
                    >
                        <option value="screen">Screen number</option>
                        <option value="frames">Longest frame gap</option>
                        <option value="moves">Longest move delay</option>
                        <option value="video">Largest video drift</option>
                    </select>
                </label>
            </div>
            {!data.complete ? <p>Some gateways haven’t reported yet. Counts are partial.</p> : null}
            {positions.size < data.screens.length ? (
                <p>
                    Multiple clients share a position. Showing the most recent reading at each
                    position.
                </p>
            ) : null}
            <p className="text-text-2">
                {active.filter((s) => s.lateBatches).length} with late moves ·{' '}
                {active.filter((s) => s.buffering).length} buffering ·{' '}
                {active.filter((s) => s.missed).length} with missed loops
            </p>
            {geometry && total <= 4096 ? (
                <div className="overflow-auto">
                    <div
                        className="grid gap-1"
                        style={{ gridTemplateColumns: 'repeat(' + columns + ', minmax(32px,1fr))' }}
                    >
                        {tiles.map(({ number, s, status }) => {
                            const warning =
                                s && (s.lateBatches || s.missed || s.buffering || s.p95 >= 30);
                            const label =
                                'Screen ' +
                                number +
                                ' · ' +
                                (s
                                    ? s.p95.toFixed(1) +
                                      ' ms p95 · ' +
                                      s.lateBatches +
                                      ' late moves · ' +
                                      s.missed +
                                      ' missed loops · ' +
                                      s.buffering +
                                      ' buffering'
                                    : status);
                            return (
                                <button
                                    key={number}
                                    type="button"
                                    title={label}
                                    aria-label={label}
                                    aria-pressed={selected === number}
                                    className={
                                        'rounded border border-line py-1 font-mono text-xs aria-pressed:border-accent ' +
                                        (!s
                                            ? 'bg-hover text-text-3'
                                            : warning
                                              ? 'bg-warn-bg text-warn'
                                              : 'bg-panel text-text')
                                    }
                                    onClick={() => {
                                        select(number);
                                        const container = table.current;
                                        const target =
                                            container?.querySelector<HTMLTableRowElement>(
                                                '[data-screen="' + number + '"]'
                                            );
                                        if (target && container)
                                            container.scrollTop +=
                                                target.getBoundingClientRect().top -
                                                container.getBoundingClientRect().top -
                                                40;
                                    }}
                                >
                                    {number}
                                    {warning ? '!' : !s ? '–' : ''}
                                </button>
                            );
                        })}
                    </div>
                    <p className="mt-1 text-xs text-text-2">
                        Select a screen to find its readings. ! marks a frame p95 of 30 ms or more,
                        late moves, missed loops or buffering. – means no current reading.
                    </p>
                </div>
            ) : null}
            <div ref={table} className="max-h-96 overflow-auto rounded-lg border border-line">
                <table
                    aria-label="Screen timing"
                    className="w-full text-right text-xs whitespace-nowrap [&_td]:px-3 [&_td]:py-2 [&_th]:px-3 [&_th]:py-2"
                >
                    <thead className="sticky top-0 z-10 bg-raised">
                        <tr>
                            {[
                                'Screen',
                                'Frame p95',
                                'Peak gap',
                                'Late moves',
                                'Worst delay',
                                'Video drift',
                                'Swaps',
                                'Missed',
                                'Buffering',
                                'Dropped frames',
                                'Playhead',
                                'Recent max',
                                'Moves',
                                'Filtered / full bytes',
                                'Misses / ghosts',
                                'Divergent',
                                'Late loads',
                                'Longest load',
                                'Waiting frames'
                            ].map((name) => (
                                <th key={name} scope="col">
                                    {name}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map(({ number, status, s }) => (
                            <tr
                                data-screen={number}
                                className={
                                    'border-t border-line ' +
                                    (number === selected ? 'bg-accent-bg' : '')
                                }
                                key={number}
                            >
                                <th scope="row" className="sticky left-0 bg-panel">
                                    {number}
                                </th>
                                {s ? (
                                    <>
                                        <td>{s.p95.toFixed(1)} ms</td>
                                        <td>{s.peak} ms</td>
                                        <td>
                                            {s.lateBatches}/{s.timedBatches}
                                        </td>
                                        <td>{s.maxLateMs} ms</td>
                                        <td>{s.mediaSamples ? s.mediaError + ' ms' : '—'}</td>
                                        <td>{s.videos ? s.swaps : '—'}</td>
                                        <td>{s.videos ? s.missed : '—'}</td>
                                        <td>
                                            {s.buffering}/{s.videos}
                                        </td>
                                        <td>{s.dropped}</td>
                                        <td>
                                            {s.videos === 1
                                                ? (s.playhead / 1000).toFixed(3) + ' s'
                                                : '—'}
                                        </td>
                                        <td>{s.max.toFixed(1)} ms</td>
                                        <td>{s.records}</td>
                                        <td>
                                            {s.candidateBytes} / {s.fullBytes}
                                        </td>
                                        <td>
                                            {s.misses} / {s.ghosts}
                                        </td>
                                        <td>{s.divergent}</td>
                                        <td>
                                            {s.lateLoads} / {s.loads}
                                        </td>
                                        <td>{s.maxLoadMs} ms</td>
                                        <td>{s.unreadyFrames}</td>
                                    </>
                                ) : (
                                    <td colSpan={18} className="text-left text-text-2">
                                        {status}
                                    </td>
                                )}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            <p className="text-text-2">
                Updates every two seconds. Frame p95 is the gap that 95% of recent frames stayed
                within. At 60 Hz, one frame takes 16.7 ms. Peak gap, move delay and estimated video
                drift show the worst readings during this check. Loop counts follow the current
                player.
            </p>
        </div>
    );
}
