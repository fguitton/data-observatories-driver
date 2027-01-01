import {
    ArrowClockwiseIcon,
    ArrowLeftIcon,
    EyeIcon,
    MonitorIcon,
    QrCodeIcon,
    StackIcon,
    TimerIcon
} from '@phosphor-icons/react';
import { authQueryOptions } from '@repo/auth/tanstack/queries';
import { hasPermission } from '@repo/db/permissions';
import { Button } from '@repo/ui/components/button';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { DateDisplay } from '@repo/ui/components/date-display';
import { EmptyState } from '@repo/ui/components/feedback';
import { PageHead, SectionHead } from '@repo/ui/components/page-head';
import { Skeleton } from '@repo/ui/components/skeleton';
import { Status } from '@repo/ui/components/status';
import { WallGlyph } from '@repo/ui/components/wall-glyph';
import { cn } from '@repo/ui/lib/utils';
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link, useHydrated } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { KIND_ICON, KIND_NAME, ForgetDevice, deviceState } from '~/components/operations/devices';
import { EnrolDevicesDialog } from '~/components/operations/EnrolDevices';
import { useIdentify } from '~/components/operations/identify';
import { ReportedLine, ReportScreen } from '~/components/operations/ReportScreen';
import {
    RECOVERY_MS,
    recoveryOf,
    reloadConsequence,
    screenNumber,
    screensNamed,
    type Position,
    type Reload
} from '~/components/operations/screens';
import { TimingDownloads } from '~/components/operations/TimingDownloads';
import {
    ShowingError,
    WallMenu,
    shortId,
    wallGeometry,
    wallMode,
    wallName
} from '~/components/operations/walls';
import { WallTiming } from '~/components/operations/WallTiming';
import { isAdmin } from '~/lib/authz';
import {
    $adminReloadScreens,
    $adminTimingProbe,
    type $adminDevicesForWall,
    type $adminGetWall
} from '~/server/admin.fns';
import {
    adminDevicesForWallQueryOptions,
    adminWallBindingMetaQueryOptions,
    adminWallQueryOptions,
    adminWallsQueryOptions
} from '~/server/admin.queries';

export const Route = createFileRoute('/admin/walls/$wallId/')({
    loader: async ({ context, params }) => {
        // Settle both initial queries before streaming the page. Otherwise the server
        // can send a skeleton while the browser already has the device list.
        const [wall] = await Promise.all([
            context.queryClient.query({
                ...adminWallQueryOptions(params.wallId),
                staleTime: 'static'
            }),
            context.queryClient.query(adminDevicesForWallQueryOptions(params.wallId)).then(
                () => {},
                () => {}
            )
        ]);
        return { wallName: wall?.name || wall?.wallId || 'Display' };
    },
    head: ({ loaderData }) => ({
        meta: [{ title: `${loaderData?.wallName ?? 'Display'} · Operations · Vizzy Studio` }]
    }),
    component: WallPage
});

type Device = Awaited<ReturnType<typeof $adminDevicesForWall>>[number];
type WallDetail = Awaited<ReturnType<typeof $adminGetWall>>;

function WallPage() {
    const { wallId } = Route.useParams();
    const [reload, setReload] = useState<Reload | null>(null);
    const [now, setNow] = useState(() => Date.now());
    const checking = !!reload && now - reload.started < RECOVERY_MS;
    const { data: wall } = useSuspenseQuery({
        ...adminWallQueryOptions(wallId),
        // While a reload's screens are rejoining, look more often.
        refetchInterval: checking ? 1500 : 5000
    });
    const { data: user } = useSuspenseQuery(authQueryOptions());
    const { data: walls = [] } = useQuery(adminWallsQueryOptions());
    const canEnrol = hasPermission(user, 'devices.manage');
    const [enrolling, setEnrolling] = useState(false);
    const [selected, setSelected] = useState<Position | null>(null);
    const [asking, setAsking] = useState<Position | 'all' | null>(null);
    const geometry = wallGeometry(wall);
    const name = wallName(wall);
    const recovery = reload ? recoveryOf(reload, wall.connectedScreens, now) : null;
    const identify = useIdentify(wall, name);
    useEffect(() => {
        if (!reload || recovery?.done) return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [reload, recovery?.done]);
    const reloading = useMutation({
        mutationFn: ({ node }: { targets: Position[]; node?: Position }) =>
            $adminReloadScreens({ data: { wallId: wall.wallId, node } }),
        onSuccess: ({ sent, at }, { targets }) => {
            setAsking(null);
            if (!sent) {
                toast.warning('No screen answered', {
                    description: 'The screen is not connected to Vizzy.'
                });
                return;
            }
            const started = Date.now();
            setNow(started);
            setReload({ targets, at, started });
        },
        onError: (e: Error) => toast.error(e.message || 'Couldn’t reload. Try again.')
    });
    const connected = distinctPositions(wall.connectedScreens);
    const askedNumber =
        asking && asking !== 'all' && geometry ? screenNumber(asking, geometry.columns) : null;
    return (
        <>
            <nav aria-label="Displays" className="-mb-2 flex gap-1 overflow-x-auto">
                <Link
                    to="/admin/devices"
                    className="flex h-control shrink-0 items-center gap-2 rounded-ctl px-3 text-text-2 hover:bg-hover hover:text-text"
                >
                    <StackIcon className="size-4" aria-hidden />
                    All devices
                </Link>
                {walls.map((w) => {
                    const g = wallGeometry(w);
                    return (
                        <Link
                            key={w.wallId}
                            to="/admin/walls/$wallId"
                            params={{ wallId: w.wallId }}
                            className="flex h-control shrink-0 items-center gap-2 rounded-ctl px-3 text-text-2 hover:bg-hover hover:text-text aria-[current=page]:bg-press aria-[current=page]:text-text"
                        >
                            {g ? (
                                <WallGlyph wall={g} boxed />
                            ) : (
                                <span className="w-glyph-box-w shrink-0" />
                            )}
                            {wallName(w)}
                        </Link>
                    );
                })}
            </nav>
            <PageHead
                title={name}
                description={
                    <span className="flex flex-col gap-1">
                        <span>
                            See what this display is showing and which screens are connected, and
                            enrol or reload its screens.
                        </span>
                        <span className="flex flex-wrap gap-x-2">
                            {wall.site ? <span>{wall.site}</span> : null}
                            <span className="font-mono">{wall.wallId}</span>
                            {geometry ? (
                                <span className="font-mono">
                                    {geometry.columns} × {geometry.rows} · {geometry.screenWidth} ×{' '}
                                    {geometry.screenHeight}
                                </span>
                            ) : null}
                        </span>
                    </span>
                }
                actions={
                    <>
                        <Button
                            variant="outline"
                            aria-pressed={identify.active}
                            disabled={!identify.available || identify.pending}
                            onClick={() => (identify.active ? identify.stop() : identify.start())}
                        >
                            <EyeIcon />
                            {identify.active ? 'Stop identifying' : 'Identify screens'}
                        </Button>
                        {canEnrol && (
                            <Button variant="outline" onClick={() => setEnrolling(true)}>
                                <QrCodeIcon />
                                Enrol devices
                            </Button>
                        )}
                        <WallMenu
                            wall={{ ...wall, boundSource: wall.boundSource ?? null }}
                            open={false}
                        />
                    </>
                }
            />
            <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_340px]">
                <div className="flex min-w-0 flex-col gap-8">
                    {identify.notice}
                    {reload && recovery && geometry ? (
                        <RecoveryNotice
                            reload={reload}
                            recovery={recovery}
                            columns={geometry.columns}
                        />
                    ) : null}
                    <ScreenMap
                        wall={wall}
                        selected={selected}
                        onSelect={setSelected}
                        reloadAll={() => setAsking('all')}
                        busy={reloading.isPending}
                    />
                    <WallFacts wall={wall} />
                    <Diagnostics key={wall.wallId} wall={wall} admin={isAdmin(user?.role)} />
                </div>
                <div className="flex min-w-0 flex-col gap-8">
                    {selected && geometry ? (
                        <ScreenPanel
                            wall={wall}
                            position={selected}
                            columns={geometry.columns}
                            busy={reloading.isPending}
                            reload={() => setAsking(selected)}
                            identify={
                                identify.available ? () => identify.start(selected) : undefined
                            }
                            close={() => setSelected(null)}
                        />
                    ) : (
                        <>
                            <Devices
                                wallId={wall.wallId}
                                connected={wall.connectedScreens}
                                waiting={wall.screens.waiting}
                                enrol={canEnrol ? () => setEnrolling(true) : undefined}
                            />
                            {user?.role === 'admin' ? (
                                <section aria-labelledby="h-recent">
                                    <SectionHead
                                        id="h-recent"
                                        title="Recent"
                                        aside={
                                            <Link
                                                to="/admin/audit"
                                                search={{ resource: 'wall' }}
                                                className="text-accent-text hover:underline"
                                            >
                                                Activity
                                            </Link>
                                        }
                                    />
                                    <p className="text-text-2">
                                        Screen history isn’t available yet. Changes to this display
                                        are listed in Activity.
                                    </p>
                                </section>
                            ) : null}
                        </>
                    )}
                </div>
            </div>
            {identify.dialog}
            <ConfirmDialog
                open={!!asking}
                onOpenChange={(open) => !open && setAsking(null)}
                title={askedNumber ? `Reload screen ${askedNumber}?` : `Reload ${name}?`}
                description={reloadConsequence(askedNumber, connected.length)}
                confirmLabel={askedNumber ? 'Reload screen' : 'Reload all screens'}
                pendingLabel="Reloading…"
                pending={reloading.isPending}
                onConfirm={() =>
                    asking &&
                    reloading.mutate(
                        asking === 'all'
                            ? { targets: connected }
                            : { targets: [asking], node: asking }
                    )
                }
            />
            {canEnrol && enrolling && (
                <EnrolDevicesDialog
                    key={wall.wallId}
                    wallId={wall.wallId}
                    wallName={name}
                    onOpenChange={setEnrolling}
                />
            )}
        </>
    );
}

/** Each position once, from the screens connected to it (a duplicated tab counts once). */
function distinctPositions(screens: readonly { col: number; row: number }[]) {
    const seen = new Map<string, Position>();
    for (const s of screens) seen.set(`${s.col}:${s.row}`, { c: s.col, r: s.row });
    return [...seen.values()];
}

/**
 * The wall's screens at their positions; connected screens bright, the others crossed out. A
 * screen is picked to see it and act on it, never reloaded by the click itself (OPS-18, OPS-20).
 */
function ScreenMap({
    wall,
    selected,
    onSelect,
    reloadAll,
    busy
}: {
    wall: WallDetail;
    selected: Position | null;
    onSelect: (position: Position | null) => void;
    reloadAll: () => void;
    busy: boolean;
}) {
    const geometry = wallGeometry(wall);
    if (!geometry)
        return (
            <EmptyState
                icon={MonitorIcon}
                title="No screen layout yet"
                body="Connect the display's screens, or set the layout from the display menu."
            />
        );
    const online = new Set(wall.connectedScreens.map((s) => `${s.col}:${s.row}`));
    const cells = Array.from({ length: geometry.rows * geometry.columns }, (_, i) => {
        const c = i % geometry.columns;
        const r = Math.floor(i / geometry.columns);
        const on = online.has(`${c}:${r}`);
        const n = screenNumber({ c, r }, geometry.columns);
        const picked = selected?.c === c && selected.r === r;
        const reported = !on && wall.reports.some((report) => report.c === c && report.r === r);
        return (
            <li
                key={`${c}:${r}`}
                style={{ aspectRatio: `${geometry.screenWidth} / ${geometry.screenHeight}` }}
            >
                <button
                    type="button"
                    aria-label={`Screen ${n}, ${on ? 'connected' : reported ? 'not connected, reported' : 'not connected'}`}
                    aria-pressed={picked}
                    className={cn(
                        'relative flex size-full items-start p-1 font-mono text-on-stage-2 hover:bg-hover focus-visible:z-10',
                        on
                            ? 'bg-surround'
                            : 'bg-stage bg-[repeating-linear-gradient(135deg,transparent_0_6px,var(--surround-line)_6px_7px)]',
                        picked && 'z-10 outline-2 outline-accent'
                    )}
                    onClick={() => onSelect(picked ? null : { c, r })}
                >
                    {n}
                </button>
            </li>
        );
    });
    return (
        <section aria-labelledby="h-screens-map">
            <SectionHead
                id="h-screens-map"
                title="Screens"
                aside={
                    <span className="flex items-center gap-3">
                        {wall.connectedScreens.length} of {geometry.columns * geometry.rows}{' '}
                        connected
                        {wall.presenceComplete ? null : (
                            <span className="text-text-3">
                                · a server has not reported, so some may be missing
                            </span>
                        )}
                        <Button
                            variant="outline"
                            size="sm"
                            disabled={!wall.connectedScreens.length || busy}
                            onClick={reloadAll}
                        >
                            <ArrowClockwiseIcon />
                            Reload all
                        </Button>
                    </span>
                }
            />
            <ul
                className="grid gap-px rounded-stage bg-surround-line p-px"
                style={{
                    gridTemplateColumns: `repeat(${geometry.columns}, minmax(0, 1fr))`,
                    maxWidth: `${Math.round((320 * geometry.columns * geometry.screenWidth) / (geometry.rows * geometry.screenHeight))}px`
                }}
            >
                {cells}
            </ul>
            <p className="mt-2 flex gap-5 text-text-2">
                <span className="flex items-center gap-1.5">
                    <span aria-hidden className="size-3 rounded-[2px] bg-surround" />
                    Connected
                </span>
                <span className="flex items-center gap-1.5">
                    <span
                        aria-hidden
                        className="size-3 rounded-[2px] bg-stage bg-[repeating-linear-gradient(135deg,transparent_0_3px,var(--surround-line-2)_3px_4px)]"
                    />
                    Not connected
                </span>
                <span>Pick a screen to see it and act on it.</span>
            </p>
        </section>
    );
}

/** The recovery check after a reload (OPS-20): which screens rejoined, and which have not. */
function RecoveryNotice({
    reload,
    recovery,
    columns
}: {
    reload: Reload;
    recovery: ReturnType<typeof recoveryOf>;
    columns: number;
}) {
    const total = reload.targets.length;
    const one = total === 1 ? screenNumber(reload.targets[0]!, columns) : null;
    const missing = recovery.waiting.map((p) => screenNumber(p, columns));
    const text = !recovery.done
        ? one
            ? `Reloading screen ${one}. Waiting for it to rejoin…`
            : `Reloading ${total} screens. ${recovery.rejoined.length} of ${total} rejoined so far…`
        : !missing.length
          ? one
              ? `Screen ${one} rejoined.`
              : `All ${total} screens rejoined.`
          : `${screensNamed(missing)} ${missing.length === 1 ? 'has' : 'have'} not rejoined after ${RECOVERY_MS / 1000} s. A reload can’t restart a browser that stopped or a computer that is off. If it stays dark, mark it as reported.`;
    return (
        <output
            className={cn(
                'flex items-center gap-2 rounded-box border px-3 py-2',
                recovery.done && missing.length ? 'border-warn text-text' : 'border-line'
            )}
        >
            <ArrowClockwiseIcon
                aria-hidden
                className={cn('size-4 shrink-0', !recovery.done && 'animate-spin')}
            />
            {text}
        </output>
    );
}

/** One screen picked on the map (A03 `screen-selected`): where it is, its state and its actions. */
function ScreenPanel({
    wall,
    position,
    columns,
    busy,
    reload,
    identify,
    close
}: {
    wall: WallDetail;
    position: Position;
    columns: number;
    busy: boolean;
    reload: () => void;
    identify?: () => void;
    close: () => void;
}) {
    const devices = useQuery(adminDevicesForWallQueryOptions(wall.wallId));
    const n = screenNumber(position, columns);
    const here = wall.connectedScreens.filter((s) => s.col === position.c && s.row === position.r);
    const on = here.length > 0;
    const since = on ? Math.min(...here.map((s) => s.since)) : null;
    const ids = new Set(here.flatMap((s) => (s.deviceId ? [s.deviceId] : [])));
    const enrolled = ((devices.data ?? []) as Device[]).filter((d) => ids.has(d.id));
    const report = on ? null : wall.reports.find((r) => r.c === position.c && r.r === position.r);
    return (
        <section aria-labelledby="h-screen" className="flex flex-col gap-4">
            <div>
                <SectionHead
                    id="h-screen"
                    title={`Screen ${n}`}
                    aside={
                        on ? (
                            <Status tone="ok">Connected</Status>
                        ) : (
                            <Status tone="err">Not connected</Status>
                        )
                    }
                />
                <p className="text-text-2">
                    Column {position.c + 1}, row {position.r + 1} of {wallName(wall)}
                </p>
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
                {since ? (
                    <>
                        <dt className="text-text-2">Connected</dt>
                        <dd>
                            <DateDisplay value={since} />
                        </dd>
                    </>
                ) : null}
                {enrolled.map((device) => (
                    <div key={device.id} className="contents">
                        <dt className="text-text-2">Device</dt>
                        <dd className="min-w-0">
                            <span className="block truncate">
                                {device.label || KIND_NAME[device.kind as keyof typeof KIND_NAME]}
                            </span>
                            <span className="block font-mono text-text-2" title={device.id}>
                                {shortId(device.id)}
                            </span>
                        </dd>
                    </div>
                ))}
                {on && !enrolled.length && !devices.isPending ? (
                    <>
                        <dt className="text-text-2">Device</dt>
                        <dd className="text-text-2">Not enrolled on this display</dd>
                    </>
                ) : null}
            </dl>
            {on ? null : (
                <p className="text-text-2">
                    Vizzy can’t reach this screen, so it can’t reload it. Check that the screen and
                    its computer are on and that Vizzy is open on it. If it stays dark, tell the
                    facility team and mark it as reported.
                </p>
            )}
            {report ? <ReportedLine report={report} /> : null}
            <div className="flex flex-wrap gap-2">
                {on ? (
                    <Button variant="outline" disabled={busy} onClick={reload}>
                        <ArrowClockwiseIcon />
                        Reload screen
                    </Button>
                ) : null}
                {on ? null : (
                    <ReportScreen
                        wallId={wall.wallId}
                        screen={position}
                        number={n}
                        reported={!!report}
                    />
                )}
                {identify ? (
                    <Button variant="outline" onClick={identify}>
                        <EyeIcon />
                        Identify
                    </Button>
                ) : null}
            </div>
            <button
                type="button"
                className="flex items-center gap-1.5 self-start text-accent-text hover:underline"
                onClick={close}
            >
                <ArrowLeftIcon className="size-3.5" aria-hidden />
                All screens and devices
            </button>
        </section>
    );
}

function WallFacts({ wall }: { wall: WallDetail }) {
    const meta = useQuery({
        ...adminWallBindingMetaQueryOptions({
            boundProjectId: wall.boundProjectId,
            boundCommitId: wall.boundCommitId,
            boundSlideId: wall.boundSlideId
        }),
        enabled: !!wall.boundProjectId
    });
    return (
        <dl className="grid grid-cols-3 gap-6 max-sm:grid-cols-1">
            <div>
                <dt className="text-text-2">Showing</dt>
                <dd>
                    {!wall.boundProjectId ? (
                        'Nothing'
                    ) : meta.data ? (
                        <>
                            <span className="block font-medium">
                                {meta.data.projectName ?? wall.boundProjectId}
                            </span>
                            {meta.data.slideName || wall.boundSlideId ? (
                                <span className="block text-text-2">
                                    Slide {meta.data.slideName ?? wall.boundSlideId}
                                </span>
                            ) : null}
                            {wall.bindingTime ? (
                                <span className="block text-text-2">
                                    Since <DateDisplay value={wall.bindingTime} />
                                </span>
                            ) : null}
                        </>
                    ) : meta.isError ? (
                        <ShowingError retry={meta.refetch} retrying={meta.isFetching} />
                    ) : (
                        <Skeleton className="h-4 w-32" />
                    )}
                </dd>
            </div>
            <div>
                <dt className="text-text-2">Started from</dt>
                <dd>{wallMode(wall)}</dd>
            </div>
            <div>
                <dt className="text-text-2">Drafts</dt>
                <dd>{wall.allowLivePreview ? 'Allowed on this display' : 'Not allowed'}</dd>
            </div>
        </dl>
    );
}

/** Collect quietly unless the operator explicitly requests the room overlay. */
function Diagnostics({ wall, admin }: { wall: WallDetail; admin: boolean }) {
    const [save, setSave] = useState(false);
    const [overlay, setOverlay] = useState(false);
    const geometry = wallGeometry(wall);
    const queryClient = useQueryClient();
    // A click on the server-rendered button before hydration would be lost.
    const hydrated = useHydrated();
    const timing = useMutation({
        mutationFn: (enabled: boolean) =>
            $adminTimingProbe({
                data: {
                    wallId: wall.wallId,
                    enabled,
                    overlay: enabled && overlay,
                    save: enabled && admin && save,
                    expectedUntil: wall.timingUntil || undefined
                }
            }),
        onSuccess: (_, enabled) => {
            void queryClient.invalidateQueries({
                queryKey: adminWallQueryOptions(wall.wallId).queryKey
            });
            setOverlay(false);
            setSave(false);
            toast.success(enabled ? 'Collecting screen timing' : 'Timing stopped');
        },
        onError: (e: Error) => toast.error(e.message)
    });
    return (
        <section aria-labelledby="h-timing" className="flex flex-col gap-3">
            <SectionHead id="h-timing" title="Playback timing" />
            <p className="max-w-160 text-text-2">
                Compare playback and live edits across screens here. Readings take a few seconds to
                arrive.
            </p>
            {admin && !wall.timingUntil && wall.timingAvailable ? (
                <label className="flex items-start gap-2">
                    <input
                        type="checkbox"
                        className="mt-1"
                        checked={save}
                        disabled={!hydrated || timing.isPending}
                        onChange={(e) => setSave(e.target.checked)}
                    />
                    <span>
                        Save session for export
                        <span className="block text-sm text-text-2">
                            Keep this run for 24 hours. You can close this page while it records.
                        </span>
                    </span>
                </label>
            ) : null}
            {!wall.timingUntil && wall.timingAvailable ? (
                <label className="flex items-center gap-2">
                    <input
                        type="checkbox"
                        checked={overlay}
                        disabled={!hydrated || timing.isPending}
                        onChange={(e) => setOverlay(e.target.checked)}
                    />
                    Also show timing on the wall
                </label>
            ) : null}
            <div className="flex flex-wrap items-center gap-3">
                <Button
                    variant="outline"
                    disabled={!hydrated || timing.isPending || !wall.timingAvailable}
                    onClick={() => timing.mutate(!wall.timingUntil)}
                >
                    <TimerIcon />
                    {wall.timingUntil ? 'Stop timing' : 'Collect timing for 5 minutes'}
                </Button>
                {wall.timingUntil ? (
                    <Status tone="accent">
                        {wall.timingOverlay ? 'On the wall and here' : 'Only here'} until{' '}
                        <DateDisplay value={wall.timingUntil} />
                    </Status>
                ) : !wall.timingAvailable ? (
                    <span className="text-text-2">Show something on the display to use this.</span>
                ) : null}
            </div>
            {wall.timingRecording ? <p>Saving this session for export.</p> : null}
            {admin ? <TimingDownloads wallId={wall.wallId} until={wall.timingUntil} /> : null}
            {wall.timingUntil ? (
                <WallTiming
                    key={wall.timingUntil}
                    wallId={wall.wallId}
                    until={wall.timingUntil}
                    geometry={geometry}
                />
            ) : null}
        </section>
    );
}

function Devices({
    wallId,
    connected,
    waiting,
    enrol
}: {
    wallId: string;
    connected: { deviceId: string | null }[];
    waiting: number;
    enrol?: () => void;
}) {
    const devices = useQuery(adminDevicesForWallQueryOptions(wallId));
    const online = new Set(connected.map((s) => s.deviceId).filter(Boolean));
    const list = (devices.data ?? []) as Device[];
    return (
        <section aria-labelledby="h-devices">
            <SectionHead
                id="h-devices"
                title="Screens and controllers"
                aside={
                    enrol && (
                        <button
                            type="button"
                            className="text-accent-text hover:underline"
                            onClick={enrol}
                        >
                            Enrol devices
                        </button>
                    )
                }
            />
            {waiting ? (
                <p className="mb-2 text-text-2">
                    {waiting} {waiting === 1 ? 'screen is' : 'screens are'} connected but not
                    enrolled. Scan their codes to enrol them.
                </p>
            ) : null}
            {devices.isPending ? (
                <Skeleton className="h-10 w-full" />
            ) : list.length ? (
                <ul className="flex flex-col divide-y divide-line border-y border-line">
                    {list.map((device) => (
                        <DeviceRow
                            key={device.id}
                            device={device}
                            wallId={wallId}
                            connected={online.has(device.id)}
                        />
                    ))}
                </ul>
            ) : (
                <EmptyState
                    icon={QrCodeIcon}
                    title="Nothing enrolled yet"
                    body={
                        enrol
                            ? 'Open Vizzy on each screen, then scan the code it shows.'
                            : 'Ask someone with Manage devices permission to scan the codes.'
                    }
                    action={enrol && <Button onClick={enrol}>Enrol devices</Button>}
                />
            )}
        </section>
    );
}

function DeviceRow({
    device,
    wallId,
    connected
}: {
    device: Device;
    wallId: string;
    connected: boolean;
}) {
    const Icon = KIND_ICON[device.kind as keyof typeof KIND_ICON] ?? MonitorIcon;
    return (
        <li className="flex items-center gap-3 py-2">
            <Icon className="size-4 shrink-0 text-text-2" aria-hidden />
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium">
                    {device.label || KIND_NAME[device.kind as keyof typeof KIND_NAME]}
                </span>
                <span className="truncate font-mono text-text-2" title={device.id}>
                    {shortId(device.id)}
                </span>
            </span>
            <span className="flex flex-col items-end">
                {deviceState(device, device.kind === 'wall' ? connected : null)}
                <span className="text-text-2">
                    <DateDisplay value={device.lastSeenAt} />
                </span>
            </span>
            <ForgetDevice device={device} wallId={wallId} />
        </li>
    );
}
