import { WarningCircleIcon } from '@phosphor-icons/react';
import { hasPermission } from '@repo/db/permissions';
import { Button } from '@repo/ui/components/button';
import { PageHead, SectionHead } from '@repo/ui/components/page-head';
import { Status } from '@repo/ui/components/status';
import { useMutation, useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';

import { Notice } from '~/components/library/AdminFeedback';
import { programHealthQueryOptions } from '~/components/operations/attention';
import { Metric } from '~/components/operations/parts';
import { isAdmin } from '~/lib/authz';
import { adminStatsQueryOptions } from '~/server/admin.queries';
import { $programRuns } from '~/server/operations.fns';
import { $retryCapture, $refreshPublishedStills, $captureProjects } from '~/server/operations.fns';

export const Route = createFileRoute('/admin/capacity')({
    loader: ({ context }) =>
        context.queryClient.query({ ...adminStatsQueryOptions(), staleTime: 'static' }),
    component: Capacity,
    head: () => ({ meta: [{ title: 'Capacity · Operations · Vizzy Studio' }] })
});

function Tiles({ children, columns }: { children: React.ReactNode; columns: string }) {
    return (
        <div
            className={
                'grid grid-cols-2 overflow-hidden rounded-box border border-line sm:divide-x sm:divide-line [&>*]:border-line max-sm:[&>*]:border-b ' +
                columns
            }
        >
            {children}
        </div>
    );
}

function MiniChart({
    title,
    points,
    unit = ''
}: {
    title: string;
    points: number[];
    unit?: string;
}) {
    const width = 360;
    const height = 120;
    const max = Math.max(1, ...points);
    const path = points
        .map((v, i) => {
            const x = (i / Math.max(1, points.length - 1)) * width;
            const y = height - (v / max) * height;
            return `${x},${y}`;
        })
        .join(' ');
    const latest = points[points.length - 1] ?? 0;
    return (
        <figure className="flex flex-col gap-2 rounded-box border border-line p-4">
            <figcaption className="flex items-center justify-between text-ui">
                <span className="font-medium">{title}</span>
                <span className="font-mono text-text-2 tabular-nums">
                    {latest.toFixed(1)}
                    {unit}
                </span>
            </figcaption>
            <svg
                viewBox={`0 0 ${width} ${height}`}
                className="h-24 w-full overflow-visible text-text-2"
                role="img"
                aria-label={`${title}, last 60 seconds`}
            >
                <polyline
                    points={path}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                />
            </svg>
        </figure>
    );
}

function Capacity() {
    const {
        data: stats,
        dataUpdatedAt,
        isRefetchError,
        refetch
    } = useSuspenseQuery({ ...adminStatsQueryOptions(), refetchInterval: 2000 });
    const health = useQuery(programHealthQueryOptions());
    const [history, setHistory] = useState<
        Array<{
            ts: number;
            cpuPercent: number;
            rssMb: number;
            incomingPerSec: number;
            outgoingPerSec: number;
        }>
    >([]);
    if (history.at(-1)?.ts !== dataUpdatedAt) {
        setHistory((prev) => [
            ...prev.filter((point) => point.ts >= dataUpdatedAt - 60_000),
            {
                ts: dataUpdatedAt,
                cpuPercent: stats.system.cpuPercent,
                rssMb: stats.system.rssMb,
                incomingPerSec: stats.bus.incomingPerSec,
                outgoingPerSec: stats.bus.outgoingPerSec
            }
        ]);
    }
    const uptimeMins = Math.floor(stats.uptime / 60);
    const uptimeHours = Math.floor(uptimeMins / 60);
    const uptime =
        uptimeHours > 0 ? `${uptimeHours} h ${uptimeMins % 60} min` : `${uptimeMins} min`;
    const series = useMemo(
        () => ({
            cpu: history.map((h) => h.cpuPercent),
            ram: history.map((h) => h.rssMb),
            in: history.map((h) => h.incomingPerSec),
            out: history.map((h) => h.outgoingPerSec)
        }),
        [history]
    );
    const h = health.data;
    const { user } = Route.useRouteContext();
    const runs = useQuery({
        queryKey: ['operations-program-runs', user?.email],
        queryFn: () => $programRuns(),
        enabled: isAdmin(user?.role),
        refetchInterval: 15000
    });
    const [filter, setFilter] = useState('');
    const captures = h?.captures;
    const refresh = useMutation({
        mutationFn: (id: string) => $refreshPublishedStills({ data: id })
    });
    const [target, setTarget] = useState('');
    const [choosing, choose] = useState(false);
    const projects = useQuery({
        queryKey: ['capture-projects'],
        queryFn: () => $captureProjects(),
        enabled: choosing && hasPermission(user, 'processing.manage')
    });
    const retry = useMutation({
        mutationFn: (id: string) => $retryCapture({ data: id }),
        onSuccess: () => health.refetch()
    });
    return (
        <>
            <PageHead
                title="Capacity"
                description="How busy Vizzy’s servers are: project code, connected screens and controllers, and how display images are delivered. Use it to investigate slow or failing displays."
            />
            <section className="my-4 rounded-box border border-line bg-panel p-4 text-sm">
                <h2 className="font-medium">Presentation previews</h2>
                {captures ? (
                    <>
                        <p className="text-text-2">
                            {captures.busy} of {captures.workers} workers busy · {captures.waiting}{' '}
                            outstanding · {captures.total} failed
                            {captures.ms !== undefined
                                ? ' · Recent render ' + (captures.ms / 1000).toFixed(1) + ' s'
                                : ''}
                        </p>
                        {!captures.workers && (
                            <p>No preview workers online. Studio will show layout previews.</p>
                        )}
                        {captures.problem && <p>{captures.problem}</p>}
                        {captures.failed.map((f) => (
                            <div key={f.id} className="mt-2 flex items-center gap-3">
                                <span className="min-w-0 flex-1 truncate">
                                    {f.problem} · Project {f.project} · Slide {f.slide}
                                </span>
                                {hasPermission(user, 'processing.manage') && (
                                    <Button
                                        disabled={retry.isPending}
                                        onClick={() => retry.mutate(f.id)}
                                    >
                                        Retry
                                    </Button>
                                )}
                            </div>
                        ))}
                        {retry.isSuccess && (
                            <output>
                                {retry.data
                                    ? 'Retry queued'
                                    : 'This preview has already been retried.'}
                            </output>
                        )}
                        {hasPermission(user, 'processing.manage') && (
                            <details
                                className="mt-3"
                                onToggle={(e) => choose(e.currentTarget.open)}
                            >
                                <summary className="cursor-pointer">
                                    Refresh published previews
                                </summary>
                                <p className="my-2 text-text-2">
                                    Render the current releases again with the latest permitted
                                    data. Saved history stays unchanged.
                                </p>
                                <form
                                    className="flex flex-wrap items-center gap-2"
                                    onSubmit={(e) => {
                                        e.preventDefault();
                                        refresh.mutate(target);
                                    }}
                                >
                                    <label>
                                        Project{' '}
                                        <select
                                            className="max-w-full rounded border border-line bg-panel p-2"
                                            value={target}
                                            required
                                            onChange={(e) => {
                                                setTarget(e.currentTarget.value);
                                                refresh.reset();
                                            }}
                                        >
                                            <option value="">
                                                {projects.isError
                                                    ? 'Could not load projects'
                                                    : projects.isLoading
                                                      ? 'Loading projects…'
                                                      : 'Choose a published project'}
                                            </option>
                                            {projects.data?.map((p) => (
                                                <option key={p.id} value={p.id}>
                                                    {p.name}
                                                </option>
                                            ))}
                                        </select>
                                    </label>
                                    <Button type="submit" disabled={!target || refresh.isPending}>
                                        Refresh previews
                                    </Button>
                                </form>
                                {refresh.isSuccess && (
                                    <output>{refresh.data} previews queued</output>
                                )}
                                {refresh.isError && (
                                    <p role="alert">
                                        Could not refresh previews. Check that the project is still
                                        published.
                                    </p>
                                )}
                            </details>
                        )}
                        {retry.isError && <p role="alert">Could not retry the preview.</p>}
                    </>
                ) : (
                    <p>Preview status unavailable</p>
                )}
            </section>
            {h?.storageIssue && <Notice state="degraded">{h.storageIssue}</Notice>}
            {h?.mail && (
                <output className="block text-sm">
                    Sign-in email on this gateway · {new Date(h.mail.at).toLocaleString()} ·{' '}
                    {h.mail.delivered
                        ? 'Mail server accepted the last message.'
                        : 'Delivery failed. Check the mail settings and server connection.'}{' '}
                    {h.mail.shared &&
                        'Sign-ins share one rate limit because the client address is unavailable.'}
                </output>
            )}
            {isRefetchError && (
                <Notice state="delayed" retry={() => void refetch()}>
                    Showing the last successful sample.
                </Notice>
            )}
            <section aria-labelledby="cap-programs" className="flex flex-col gap-2">
                <SectionHead id="cap-programs" title="Project code" />
                {health.isError || h?.state === 'unavailable' ? (
                    <Status tone="err" icon={WarningCircleIcon}>
                        {health.isError
                            ? 'Can’t check whether project code can run'
                            : 'Builds unavailable · ' + h?.mode}
                    </Status>
                ) : (
                    <p className="text-body text-text-2">
                        {!h
                            ? 'Checking project code services…'
                            : h.state === 'busy'
                              ? 'Project code is at capacity. New previews wait until a slot is free.'
                              : 'Project code can run.'}
                    </p>
                )}
                {runs.isError && <p role="alert">Couldn’t load project runs.</p>}
                {isAdmin(user?.role) && runs.data && (
                    <details className="rounded-box border border-line px-4 py-3">
                        <summary className="cursor-pointer font-medium">
                            Gateway slots and project runs
                        </summary>
                        {runs.data.gateways.map((g) => (
                            <p key={g.node}>
                                {g.node} · {g.free} of {g.capacity} slots free{' '}
                                {g.previews !== undefined ? ' · ' + g.previews + ' in preview' : ''}
                                {g.pressure ? ' · under load' : ''}
                            </p>
                        ))}
                        <p className="py-2 text-text-2">
                            Up to 100 active leases and recorded problems, including older releases.
                            Times show the last checkpoint or input.
                        </p>
                        <input
                            className="w-full rounded border bg-bg px-3 py-2"
                            placeholder="Filter by project ID, program, state or gateway"
                            aria-label="Filter project runs"
                            value={filter}
                            onChange={(e) => setFilter(e.target.value)}
                        />
                        <ul className="divide-y divide-line">
                            {runs.data.rows
                                .filter((row) =>
                                    [row.project, row.name, row.node, row.state, row.kind]
                                        .join(' ')
                                        .toLowerCase()
                                        .includes(filter.toLowerCase())
                                )
                                .map((r, i) => (
                                    <li className="py-2" key={r.project + r.name + i}>
                                        <Link
                                            className="underline"
                                            to="/quarry/projects/$projectId/run"
                                            params={{ projectId: r.project }}
                                        >
                                            {r.project}
                                        </Link>{' '}
                                        · {r.kind} {r.name} · {r.state} · {r.node ?? 'Unassigned'} ·{' '}
                                        {r.at ? new Date(r.at).toLocaleString() : 'No data yet'} ·{' '}
                                        {r.restarts} recoveries
                                    </li>
                                ))}
                        </ul>
                    </details>
                )}
                {!!h?.stopped.length && (
                    <ul
                        aria-label="Stopped server code"
                        className="flex flex-col divide-y divide-line rounded-box border border-line"
                    >
                        {h.stopped.map((p) => (
                            <li
                                key={(p.projectId ?? p.name) + (p.preview ? ':preview' : '')}
                                className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
                            >
                                <span className="min-w-0">
                                    {p.projectId ? (
                                        <Link
                                            to="/quarry/projects/$projectId/run"
                                            params={{ projectId: p.projectId }}
                                            className="font-medium underline-offset-2 hover:underline"
                                        >
                                            {p.name}
                                        </Link>
                                    ) : (
                                        <span className="font-medium">{p.name}</span>
                                    )}
                                    {p.preview && <span className="text-text-2"> · preview</span>}
                                    <span className="block text-ui text-text-2">
                                        {p.reason[0]!.toUpperCase() + p.reason.slice(1)}. Resumes
                                        once the container engine answers.
                                    </span>
                                </span>
                                <Status tone="err" icon={WarningCircleIcon}>
                                    Stopped since{' '}
                                    {new Date(p.since).toLocaleTimeString([], {
                                        hour: '2-digit',
                                        minute: '2-digit'
                                    })}
                                </Status>
                            </li>
                        ))}
                    </ul>
                )}
                {h && (
                    <details className="text-ui text-text-2">
                        <summary className="cursor-pointer">Details</summary>
                        {`${h.mode} · ${h.state} · ${h.free} free ${h.free === 1 ? 'slot' : 'slots'}`}
                    </details>
                )}
                {h?.cannotStart && (
                    <p className="text-ui text-text-2">
                        The container engine responds but can’t start guests:{' '}
                        {h.cannotStart.failedProbes} test{' '}
                        {h.cannotStart.failedProbes === 1 ? 'start' : 'starts'} failed. Each new
                        attempt waits longer.
                    </p>
                )}
                {!!h?.stranded && (
                    <p className="text-ui text-text-2">
                        {h.stranded} unstarted {h.stranded === 1 ? 'guest' : 'guests'} waiting for
                        removal when the engine answers.
                    </p>
                )}
            </section>
            <section aria-labelledby="cap-db" className="flex flex-col gap-2">
                <SectionHead id="cap-db" title="Stored" />
                <Tiles columns="sm:grid-cols-4">
                    <Metric title="People" value={stats.db.users} />
                    <Metric title="Projects" value={stats.db.projects} />
                    <Metric title="Versions" value={stats.db.commits} />
                    <Metric title="Media files" value={stats.db.assets} />
                </Tiles>
            </section>
            <section aria-labelledby="cap-live" className="flex flex-col gap-2">
                <SectionHead id="cap-live" title="Connected to this gateway" />
                <Tiles columns="sm:grid-cols-3">
                    <Metric title="Editors" value={stats.live.editor} />
                    <Metric title="Display screens" value={stats.live.wall} />
                    <Metric title="Controllers" value={stats.live.controller} />
                </Tiles>
            </section>
            <section aria-labelledby="cap-system" className="flex flex-col gap-2">
                <SectionHead id="cap-system" title="This server" />
                <Tiles columns="sm:grid-cols-5">
                    <Metric title="Up for" value={uptime} />
                    <Metric title="Processor" value={`${stats.system.cpuPercent.toFixed(1)}%`} />
                    <Metric title="Memory" value={`${stats.system.rssMb.toFixed(0)} MB`} />
                    <Metric title="Heap" value={`${stats.system.heapUsedMb.toFixed(0)} MB`} />
                    <Metric title="Videos playing" value={stats.bus.activeVideos} />
                </Tiles>
                <Tiles columns="sm:grid-cols-4">
                    <Metric title="Messages in / s" value={stats.bus.incomingPerSec.toFixed(1)} />
                    <Metric title="Messages out / s" value={stats.bus.outgoingPerSec.toFixed(1)} />
                    <Metric title="Changes waiting" value={stats.bus.dirtyScopes} />
                    <Metric title="Sync frames" value={stats.bus.videoSyncFrames} />
                </Tiles>
                <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                    <MiniChart title="Processor" points={series.cpu} unit="%" />
                    <MiniChart title="Memory" points={series.ram} unit=" MB" />
                    <MiniChart title="Messages in" points={series.in} unit="/s" />
                    <MiniChart title="Messages out" points={series.out} unit="/s" />
                </div>
            </section>
            <section aria-labelledby="cap-cluster" className="flex flex-col gap-3">
                <SectionHead id="cap-cluster" title="Gateways and tile delivery" />
                {stats.cluster ? (
                    <>
                        <p className="text-body">
                            Readiness:{' '}
                            <span className="font-medium">{stats.cluster.readiness}</span>
                        </p>
                        {stats.cluster.stale && (
                            <Status tone="warn" icon={WarningCircleIcon} role="alert">
                                Discovery is delayed. Showing the last known state.
                            </Status>
                        )}
                        <ul className="flex flex-col divide-y divide-line rounded-box border border-line">
                            {stats.cluster.members.map((member) => {
                                const state = !member.compatible
                                    ? 'Incompatible'
                                    : member.draining
                                      ? 'Draining'
                                      : member.boot === stats.cluster?.boot
                                        ? 'This gateway'
                                        : !member.connected
                                          ? 'Disconnected'
                                          : member.rtt === null
                                            ? 'Connecting'
                                            : `Connected · ${member.rtt} ms`;
                                const bad =
                                    !member.compatible ||
                                    (!member.connected && member.boot !== stats.cluster?.boot);
                                return (
                                    <li
                                        key={member.boot}
                                        className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
                                    >
                                        <span className="min-w-0">
                                            <span className="font-medium">{member.node}</span>{' '}
                                            <code className="font-mono text-ui text-text-2">
                                                {member.boot.slice(0, 8)} ·{' '}
                                                {member.build.slice(0, 12)} · protocol{' '}
                                                {member.protocol}
                                            </code>
                                        </span>
                                        <Status
                                            tone={
                                                bad
                                                    ? member.compatible
                                                        ? 'warn'
                                                        : 'err'
                                                    : 'neutral'
                                            }
                                            icon={bad ? WarningCircleIcon : undefined}
                                        >
                                            {state}
                                        </Status>
                                    </li>
                                );
                            })}
                        </ul>
                        <div className="overflow-x-auto rounded-box border border-line">
                            <table className="w-full text-right text-ui whitespace-nowrap tabular-nums">
                                <caption className="px-4 pt-3 pb-2 text-left text-text-2">
                                    Totals since each gateway started
                                </caption>
                                <thead className="text-text-2">
                                    <tr>
                                        {[
                                            'Gateway',
                                            'Screens',
                                            'Reads',
                                            'Local hits',
                                            'Joined',
                                            'Peer hits / attempts',
                                            'Peer MiB in / out',
                                            'Origin reads',
                                            'Origin MiB',
                                            'Avg origin ms',
                                            'Active / queued',
                                            'Peak queue',
                                            'Rejected',
                                            'Origin errors',
                                            'Cache MiB',
                                            'RSS MiB'
                                        ].map((label) => (
                                            <th
                                                className="px-3 py-2 font-medium first:text-left"
                                                scope="col"
                                                key={label}
                                            >
                                                {label}
                                            </th>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody>
                                    {stats.cluster.members.map((member) => {
                                        const m = member.metrics;
                                        const mib = (n: number) => (n / 1048576).toFixed(1);
                                        return (
                                            <tr className="border-t border-line" key={member.boot}>
                                                <th
                                                    className="px-3 py-2 text-left font-medium"
                                                    scope="row"
                                                >
                                                    {member.node} · {member.boot.slice(0, 8)}
                                                </th>
                                                {m ? (
                                                    [
                                                        m.screens,
                                                        m.reads,
                                                        m.reads
                                                            ? ((m.hits * 100) / m.reads).toFixed(
                                                                  1
                                                              ) + '%'
                                                            : '—',
                                                        m.joined,
                                                        m.peerHits + ' / ' + m.peerAttempts,
                                                        mib(m.peerBytes) +
                                                            ' / ' +
                                                            mib(m.servedBytes),
                                                        m.originReads,
                                                        mib(m.originBytes),
                                                        m.originReads
                                                            ? (m.originMs / m.originReads).toFixed(
                                                                  1
                                                              )
                                                            : '—',
                                                        m.active + ' / ' + m.queued,
                                                        m.peakQueue,
                                                        m.rejected,
                                                        m.originErrors,
                                                        mib(m.used),
                                                        mib(m.rssBytes)
                                                    ].map((value, i) => (
                                                        <td className="px-3 py-2 font-mono" key={i}>
                                                            {value}
                                                        </td>
                                                    ))
                                                ) : (
                                                    <td
                                                        colSpan={15}
                                                        className="px-3 py-2 text-left text-text-2"
                                                    >
                                                        Waiting for a sample
                                                    </td>
                                                )}
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                        {stats.cluster.monitors.length > 0 && (
                            <ul className="flex flex-col gap-1 text-ui text-text-2">
                                {stats.cluster.monitors.map((monitor) => (
                                    <li
                                        key={monitor.wall}
                                        className="flex flex-wrap justify-between gap-2"
                                    >
                                        <span>
                                            {monitor.wall} · {monitor.screens}{' '}
                                            {monitor.screens === 1 ? 'screen' : 'screens'}
                                        </span>
                                        <span>
                                            Monitored by{' '}
                                            <code className="font-mono">
                                                {monitor.owner.slice(0, 8)}
                                            </code>{' '}
                                            · epoch {monitor.epoch}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        )}
                        <p className="text-ui text-text-3">
                            Counts are sampled across connected gateways. Which gateway monitors a
                            display does not affect playback.
                        </p>
                    </>
                ) : (
                    <p className="text-body text-text-2">Waiting for gateway discovery…</p>
                )}
            </section>
        </>
    );
}
