import {
    ArrowLeftIcon,
    ArrowRightIcon,
    CaretDownIcon,
    CheckIcon,
    ClockIcon,
    DotsThreeIcon,
    PauseIcon,
    PencilSimpleIcon,
    PlayIcon,
    PlusIcon,
    StackIcon,
    TrashIcon,
    UsersIcon,
    WarningIcon,
    XIcon
} from '@phosphor-icons/react';
import { authQueryOptions } from '@repo/auth/tanstack/queries';
import type { SignageSlideEntry } from '@repo/db/documents';
import type { StageLayout } from '@repo/db/schema';
import { Button } from '@repo/ui/components/button';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import {
    Dialog,
    DialogBody,
    DialogClose,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle
} from '@repo/ui/components/dialog';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger
} from '@repo/ui/components/dropdown-menu';
import { EmptyState } from '@repo/ui/components/feedback';
import { Field } from '@repo/ui/components/field';
import { Input } from '@repo/ui/components/input';
import { Label } from '@repo/ui/components/label';
import { SectionHead } from '@repo/ui/components/page-head';
import { Severity, Status } from '@repo/ui/components/status';
import { WallGlyph } from '@repo/ui/components/wall-glyph';
import { cn } from '@repo/ui/lib/utils';
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';

import { field } from '~/components/library/ProjectLibrary';
import { PublishedStill } from '~/components/PublishedStill';
import { ReadOnlySlide } from '~/components/ReadOnlySlide';
import { entrySeconds, formatSeconds, loopStatus } from '~/components/signage/loop';
import { SchedulePlanner } from '~/components/signage/SchedulePlanner';
import { WallPresetPicker } from '~/components/WallPresetPicker';
import { useFonts } from '~/hooks/useFonts';
import { canEditSlideshow, canManageSlideshow, managesAllSignage } from '~/lib/signageAccess';
import { createAutosave, STALE_LOOP_MESSAGE, type AutosaveState } from '~/lib/signageAutosave';
import { publication } from '~/lib/signagePublication';
import { commitQueryOptions } from '~/server/projects.queries';
import {
    $deleteSignageSlideshow,
    $publishSignageLoop,
    $saveSignageDraft,
    type $getSignageSlideshow
} from '~/server/signage.fns';
import {
    signageEntryStatusQueryOptions,
    signageSchedulingQueryOptions,
    signageSlideshowQueryOptions,
    signageSlideshowsQueryOptions,
    signageSourcesQueryOptions
} from '~/server/signage.queries';

export const Route = createFileRoute('/_auth/quarry/signage/$slideshowId')({
    loader: async ({ context, params }) => {
        const [loop] = await Promise.all([
            context.queryClient.query({
                ...signageSlideshowQueryOptions(params.slideshowId),
                staleTime: 'static'
            }),
            context.queryClient.query({
                ...signageEntryStatusQueryOptions(params.slideshowId),
                staleTime: 'static'
            })
        ]);
        return { name: loop.name };
    },
    component: SignageAuthoring,
    head: ({ loaderData }) => ({
        meta: [{ title: `${loaderData?.name ?? 'Signage loop'} · Studio · Vizzy Studio` }]
    })
});

type Loop = Awaited<ReturnType<typeof $getSignageSlideshow>>;
type Slide = { projectId: string; commitId?: string; slideId: string; title: string };
const DURATIONS = [10, 15, 20, 30, 45, 60];
/** Pauses after one slide, in seconds, besides the loop's own. */
const PAUSES = [0, 1, 2, 5, 10];

function SignageAuthoring() {
    const { slideshowId } = Route.useParams();
    const { data: loop } = useSuspenseQuery(signageSlideshowQueryOptions(slideshowId));
    return <LoopEditor key={loop.id} saved={loop} />;
}

/** The slide a loop entry or a library tile points at, drawn from its project's current release. */
function useReleasedSlide(commitId: string | undefined, slideId: string) {
    const commit = useQuery({ ...commitQueryOptions(commitId ?? ''), enabled: !!commitId });
    return commit.data?.content?.slides.find((s) => s.id === slideId) ?? null;
}

function useWidth<T extends HTMLElement>() {
    const ref = useRef<T>(null);
    const [width, setWidth] = useState(0);
    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return;
        const measure = () => setWidth(el.clientWidth);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        return () => observer.disconnect();
    }, []);
    return [ref, width] as const;
}

/** A released slide at the loop's wall proportions; its title shows until the slide has drawn. */
function Poster({
    slide,
    layout,
    className,
    children
}: {
    slide: Slide;
    layout: StageLayout;
    className?: string;
    children?: ReactNode;
}) {
    const [ref, width] = useWidth<HTMLDivElement>();
    const released = useReleasedSlide(slide.commitId, slide.slideId);
    return (
        <div
            ref={ref}
            className={cn('relative overflow-hidden bg-stage', className)}
            style={{
                aspectRatio: `${layout.columns * layout.screenWidth} / ${layout.rows * layout.screenHeight}`
            }}
        >
            {released && width ? (
                <ReadOnlySlide
                    layers={released.layers}
                    background={released.program}
                    layout={layout}
                    width={width}
                />
            ) : (
                <span className="absolute inset-0 grid place-items-center p-2 text-center text-ui text-on-stage-2">
                    {slide.title}
                </span>
            )}
            {slide.commitId && (
                <PublishedStill
                    project={slide.projectId}
                    commit={slide.commitId}
                    slide={slide.slideId}
                    full={width > 640}
                    className="pointer-events-none absolute inset-0 block"
                />
            )}
            {children}
        </div>
    );
}

function ProjectFonts({ projectId }: { projectId: string }) {
    useFonts(projectId);
    return null;
}

function LoopEditor({ saved }: { saved: Loop }) {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const { data: user } = useSuspenseQuery(authQueryOptions());
    const [loop, setLoop] = useState(saved);
    // The draft's own lists and display size: what plays changes only through Publish loop.
    const { data: entryStatus } = useSuspenseQuery(signageEntryStatusQueryOptions(saved.id));
    const resolved = entryStatus.draft;
    const sources = useQuery(signageSourcesQueryOptions(loop.draft.layout));
    const scheduling = useQuery(signageSchedulingQueryOptions(saved.id));
    const canEdit = canEditSlideshow(user, saved);
    const canManage = canManageSlideshow(user, saved);
    /** Operations publish at once; everyone else's Publish loop waits for them (GAL-63). */
    const approves = managesAllSignage(user);
    const [saving, setSaving] = useState<AutosaveState>({ kind: 'idle' });
    const [selected, setSelected] = useState<string | null>(null);
    const [dialog, setDialog] = useState<'rename' | 'share' | 'delete' | null>(null);

    // Every project's current release (decision 26): the library's, else the saved resolution.
    const releases = new Map<string, { commitId: string; project: string }>();
    for (const r of resolved)
        if (r.commitId && r.projectName)
            releases.set(r.entry.projectId, { commitId: r.commitId, project: r.projectName });
    for (const s of sources.data ?? [])
        releases.set(s.projectId, { commitId: s.commitId, project: s.projectName });
    const titles = new Map<string, string>();
    for (const s of sources.data ?? [])
        for (const slide of s.slides) titles.set(`${s.projectId}:${slide.id}`, slide.name);
    for (const r of resolved)
        if (r.slideName) titles.set(`${r.entry.projectId}:${r.entry.slideId}`, r.slideName);
    const problems = new Map(
        resolved.filter((r) => !r.valid).map((r) => [r.entry.id, r.reason ?? 'Not available'])
    );
    const slideOf = (entry: Pick<SignageSlideEntry, 'projectId' | 'slideId'>): Slide => ({
        projectId: entry.projectId,
        slideId: entry.slideId,
        commitId: releases.get(entry.projectId)?.commitId,
        title:
            titles.get(`${entry.projectId}:${entry.slideId}`) ??
            'Slide no longer in its project’s release'
    });

    // Changes save on their own, a moment after the last one (S16 "Draft · saved"), one at a time
    // against the version the last save returned; leaving saves what is still waiting.
    const [autosave] = useState(() =>
        createAutosave<Loop>({
            version: saved.updatedAt,
            delayMs: 700,
            write: async (next, expected, request) => {
                const updated = await $saveSignageDraft({
                    signal: request.signal,
                    // The save on leaving outlives the page (keepalive), like a beacon.
                    ...(request.keepalive
                        ? { fetch: (input, init) => fetch(input, { ...init, keepalive: true }) }
                        : {}),
                    data: {
                        id: next.id,
                        name: next.name,
                        draft: next.draft,
                        collaborators: next.collaborators,
                        expectedUpdatedAt: expected
                    }
                });
                void queryClient.invalidateQueries({ queryKey: ['signage', 'slideshows'] });
                return updated.updatedAt;
            },
            onState: (state) => {
                setSaving(state);
                // Also heard after the editor has closed, when a save on leaving fails.
                if (state.kind === 'failed')
                    toast.error('Could not save the loop', { description: state.message });
                if (state.kind === 'stale') toast.error(STALE_LOOP_MESSAGE);
            }
        })
    );
    useEffect(() => {
        window.addEventListener('pagehide', autosave.leave);
        return () => {
            window.removeEventListener('pagehide', autosave.leave);
            autosave.flush();
        };
    }, [autosave]);
    const change = (update: (current: Loop) => Loop) => {
        if (!canEdit || saving.kind === 'stale') return;
        const next = update(loop);
        setLoop(next);
        autosave.change(next);
    };

    const entries = loop.draft.entries;
    const inLoop = new Set(entries.map((e) => `${e.projectId}:${e.slideId}`));
    const add = (projectId: string, slideIds: string[], at = entries.length) => {
        const fresh = slideIds
            .filter((id) => !inLoop.has(`${projectId}:${id}`))
            .map((slideId) => ({ id: crypto.randomUUID(), projectId, slideId }));
        if (!fresh.length) {
            toast('Already in the loop');
            return;
        }
        change((current) => {
            const next = [...current.draft.entries];
            next.splice(at, 0, ...fresh);
            return { ...current, draft: { ...current.draft, entries: next } };
        });
        setSelected(fresh[0]!.id);
    };
    const move = (id: string, to: number) =>
        change((current) => {
            const next = current.draft.entries.filter((e) => e.id !== id);
            const entry = current.draft.entries.find((e) => e.id === id)!;
            next.splice(Math.max(0, Math.min(next.length, to)), 0, entry);
            return { ...current, draft: { ...current.draft, entries: next } };
        });
    const remove = (id: string) => {
        const entry = entries.find((e) => e.id === id);
        change((current) => ({
            ...current,
            draft: { ...current.draft, entries: current.draft.entries.filter((e) => e.id !== id) }
        }));
        if (selected === id) setSelected(null);
        if (entry) toast(`Removed ${slideOf(entry).title}`);
    };
    const setEntry = (id: string, patch: Partial<SignageSlideEntry>) =>
        change((current) => ({
            ...current,
            draft: {
                ...current.draft,
                entries: current.draft.entries.map((e) => (e.id === id ? { ...e, ...patch } : e))
            }
        }));
    const setDuration = (id: string, seconds: number) =>
        setEntry(id, { displayDurationMs: seconds * 1000 });
    /** The pause after one slide; undefined follows the loop's pause. */
    const setPause = (id: string, seconds: number | undefined) =>
        setEntry(id, { gapDurationMs: seconds === undefined ? undefined : seconds * 1000 });
    /** The loop's display size, slide time, pause and gap mode, part of the draft like its slides. */
    const setTiming = (
        timing: Partial<
            Pick<
                Loop['draft'],
                'layout' | 'defaultDisplayDurationMs' | 'defaultGapDurationMs' | 'gapMode'
            >
        >
    ) => change((current) => ({ ...current, draft: { ...current.draft, ...timing } }));

    const remove_ = useMutation({
        mutationFn: () => $deleteSignageSlideshow({ data: { id: saved.id } }),
        onSuccess: async () => {
            toast.success(`${saved.name} deleted`);
            await navigate({ to: '/quarry/signage' });
            // Leave first, then drop the deleted loop's queries: refetching them would fail.
            queryClient.removeQueries({
                queryKey: signageSlideshowQueryOptions(saved.id).queryKey
            });
            await queryClient.invalidateQueries({
                queryKey: signageSlideshowsQueryOptions().queryKey,
                exact: true
            });
        },
        onError: (e: Error) => toast.error(e.message)
    });

    // The displays play what Operations approved; the draft waits for Publish loop (GAL-63).
    const publish = useMutation({
        mutationFn: () =>
            $publishSignageLoop({
                data: {
                    id: saved.id,
                    updatedAt: autosave.version(),
                    liveRevision: saved.liveRevision
                }
            }),
        onSuccess: async (updated) => {
            queryClient.setQueryData(signageSlideshowQueryOptions(saved.id).queryKey, updated);
            toast.success(
                updated.review
                    ? 'Sent to Operations. The displays play the published loop until they approve.'
                    : approves
                      ? 'Published. The displays play it from each slide’s next turn.'
                      : 'Nothing to approve: the displays already play this loop.'
            );
            await queryClient.invalidateQueries({ queryKey: ['signage', 'slideshows'] });
        },
        onError: async (e: Error) => {
            toast.error(e.message);
            // A retry goes against what plays now.
            await queryClient.invalidateQueries({ queryKey: ['signage', 'slideshows'] });
        }
    });
    const state = publication({ live: saved, draft: loop.draft, review: saved.review });
    const unsaved = saving.kind === 'saving' || saving.kind === 'failed' || saving.kind === 'stale';

    const total = entries.reduce((sum, e) => sum + entrySeconds(loop.draft, e), 0);
    const status = loopStatus(saved);
    const note = !canEdit
        ? 'You can see this loop but not change it'
        : saving.kind === 'saving'
          ? 'Saving…'
          : saving.kind === 'failed'
            ? 'Not saved'
            : saving.kind === 'stale'
              ? 'Not saved: someone else changed this loop. Reload to see their changes.'
              : saving.kind === 'saved'
                ? `Saved ${new Date(saving.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`
                : 'Changes save as you go';
    const projects = [...new Set(entries.map((e) => e.projectId))];

    return (
        <div className="flex h-full min-h-0 flex-col">
            {projects.map((id) => (
                <ProjectFonts key={id} projectId={id} />
            ))}
            <section
                aria-label="Signage loop"
                className="flex min-h-control shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-line bg-panel px-6 py-2 max-sm:px-4"
            >
                <nav
                    aria-label="Breadcrumb"
                    className="flex min-w-0 flex-1 items-center gap-2 max-sm:basis-full"
                >
                    <Link
                        to="/quarry/signage"
                        className="shrink-0 whitespace-nowrap text-text-2 hover:text-text"
                    >
                        Signage loops
                    </Link>
                    <span aria-hidden className="text-text-3">
                        /
                    </span>
                    <h1 className="min-w-0 truncate font-semibold">{loop.name}</h1>
                    <span className="flex shrink-0 items-center gap-1.5 rounded-ctl border border-line px-1.5 font-mono text-ui text-text-2">
                        <WallGlyph wall={loop.draft.layout} boxed />
                        {loop.draft.layout.columns} × {loop.draft.layout.rows}
                    </span>
                </nav>
                <span className="text-ui text-text-2" aria-live="polite">
                    {note}
                </span>
                {saving.kind === 'failed' ? (
                    <Button size="xs" variant="outline" onClick={autosave.retry}>
                        Try again
                    </Button>
                ) : saving.kind === 'stale' ? (
                    <Button size="xs" variant="outline" onClick={() => window.location.reload()}>
                        Reload
                    </Button>
                ) : null}
                {state === 'waiting' ? (
                    <Status icon={ClockIcon}>Waiting for Operations</Status>
                ) : state === 'published' ? (
                    <Status>Published</Status>
                ) : canEdit ? (
                    <>
                        {state === 'outOfDate' ? (
                            <span className="text-ui text-warn">
                                Changed since this was asked. Ask again.
                            </span>
                        ) : null}
                        {entries.length ? null : (
                            <span id="publish-why" className="text-ui text-text-2">
                                Add a slide to publish
                            </span>
                        )}
                        <Button
                            size="sm"
                            disabled={!entries.length || unsaved || publish.isPending}
                            aria-describedby={entries.length ? undefined : 'publish-why'}
                            onClick={() => publish.mutate()}
                        >
                            {publish.isPending ? 'Publishing…' : 'Publish loop'}
                        </Button>
                    </>
                ) : null}
                <Status tone={status.tone}>{status.label}</Status>
                {canEdit ? (
                    <DropdownMenu>
                        <DropdownMenuTrigger
                            render={
                                <Button variant="ghost" size="icon" aria-label="Loop actions" />
                            }
                        >
                            <DotsThreeIcon />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-56">
                            <DropdownMenuItem onClick={() => setDialog('rename')}>
                                <PencilSimpleIcon /> Rename…
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => setDialog('share')}>
                                <UsersIcon /> Share…
                            </DropdownMenuItem>
                            {canManage ? (
                                <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                        variant="destructive"
                                        disabled={saved.enabled}
                                        onClick={() => setDialog('delete')}
                                    >
                                        <TrashIcon />
                                        {saved.enabled
                                            ? 'Can’t delete while it plays. Ask Operations to stop it.'
                                            : 'Delete loop…'}
                                    </DropdownMenuItem>
                                </>
                            ) : null}
                        </DropdownMenuContent>
                    </DropdownMenu>
                ) : null}
            </section>
            <div className="grid min-h-0 flex-1 grid-cols-[300px_minmax(0,1fr)] max-lg:grid-cols-[240px_minmax(0,1fr)] max-md:flex max-md:flex-col max-md:overflow-y-auto">
                <aside
                    aria-labelledby="h-released"
                    className="flex min-h-0 flex-col gap-4 overflow-y-auto border-r border-line bg-panel p-4 max-md:max-h-80 max-md:border-r-0 max-md:border-b"
                >
                    <h2 id="h-released" className="text-body font-semibold">
                        Released slides
                    </h2>
                    {sources.isPending ? (
                        <p className="text-text-2">Loading…</p>
                    ) : !sources.data?.length ? (
                        <p className="text-text-2">
                            None of your projects has a release made for {loop.draft.layout.columns}{' '}
                            × {loop.draft.layout.rows} screens yet. Release one in Studio, then add
                            its slides here.
                        </p>
                    ) : (
                        sources.data.map((source) => (
                            <section key={source.projectId} className="flex flex-col gap-2">
                                <div className="flex items-center justify-between gap-2">
                                    <p className="min-w-0 truncate text-ui font-medium">
                                        {source.projectName}
                                    </p>
                                    {canEdit ? (
                                        <Button
                                            size="xs"
                                            variant="ghost"
                                            onClick={() =>
                                                add(
                                                    source.projectId,
                                                    source.slides.map((s) => s.id)
                                                )
                                            }
                                        >
                                            <PlusIcon /> Add all
                                        </Button>
                                    ) : null}
                                </div>
                                <ul className="grid gap-2">
                                    {source.slides.map((slide) => {
                                        const already = inLoop.has(
                                            `${source.projectId}:${slide.id}`
                                        );
                                        return (
                                            <li key={slide.id}>
                                                <button
                                                    type="button"
                                                    disabled={!canEdit}
                                                    draggable={canEdit}
                                                    onDragStart={(e) =>
                                                        e.dataTransfer.setData(
                                                            'application/x-vizzy-slide',
                                                            JSON.stringify({
                                                                projectId: source.projectId,
                                                                slideId: slide.id
                                                            })
                                                        )
                                                    }
                                                    onClick={() =>
                                                        add(source.projectId, [slide.id])
                                                    }
                                                    aria-label={
                                                        (already ? 'In the loop: ' : 'Add ') +
                                                        slide.name
                                                    }
                                                    title={slide.name}
                                                    className={cn(
                                                        'block w-full overflow-hidden rounded-ctl border border-line outline-accent focus-visible:outline-2',
                                                        already && 'border-accent'
                                                    )}
                                                >
                                                    <Poster
                                                        slide={{
                                                            projectId: source.projectId,
                                                            commitId: source.commitId,
                                                            slideId: slide.id,
                                                            title: slide.name
                                                        }}
                                                        layout={loop.draft.layout}
                                                    >
                                                        {already ? (
                                                            <span className="text-accent-fg absolute top-1 right-1 grid size-5 place-items-center rounded-full bg-accent">
                                                                <CheckIcon className="size-3" />
                                                            </span>
                                                        ) : null}
                                                    </Poster>
                                                </button>
                                            </li>
                                        );
                                    })}
                                </ul>
                            </section>
                        ))
                    )}
                </aside>
                <main className="flex min-h-0 flex-col gap-6 overflow-y-auto px-6 py-6 max-sm:px-4">
                    {saved.declined && !saved.review ? (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-ctl border border-warn bg-warn-bg px-3 py-2">
                            <Severity level="warn">Declined</Severity>
                            <span className="min-w-0 flex-1">
                                {saved.declined.reason
                                    ? `Operations declined this loop: ${saved.declined.reason}`
                                    : 'Operations declined this loop.'}{' '}
                                Your draft is kept. Change it and publish again.
                            </span>
                        </div>
                    ) : null}
                    <Preview
                        loop={loop}
                        slideOf={slideOf}
                        selected={selected}
                        onShow={setSelected}
                    />
                    <section aria-labelledby="h-loop" className="flex flex-col gap-3">
                        <SectionHead
                            id="h-loop"
                            title="Loop"
                            aside={
                                <span className="font-mono text-text-2">
                                    {entries.length} {entries.length === 1 ? 'slide' : 'slides'} ·{' '}
                                    {formatSeconds(total)}
                                </span>
                            }
                        />
                        <LoopTiles
                            loop={loop}
                            canEdit={canEdit}
                            slideOf={slideOf}
                            problems={problems}
                            selected={selected}
                            onSelect={setSelected}
                            onMove={move}
                            onRemove={remove}
                            onDuration={setDuration}
                            onPause={setPause}
                            onDropSlide={(projectId, slideId, at) => add(projectId, [slideId], at)}
                        />
                        {entries.length ? (
                            <div
                                aria-hidden
                                className="flex h-1.5 gap-px overflow-hidden rounded-full"
                            >
                                {entries.map((e) => (
                                    <span
                                        key={e.id}
                                        className={cn(
                                            'h-full',
                                            e.id === selected ? 'bg-accent' : 'bg-text-3'
                                        )}
                                        style={{ flex: entrySeconds(loop.draft, e) }}
                                    />
                                ))}
                            </div>
                        ) : null}
                        <div className="flex flex-wrap items-end gap-4">
                            <WallPresetPicker
                                idPrefix="loop-size"
                                className="text-ui"
                                value={loop.draft.layout}
                                disabled={!canEdit}
                                onChange={(layout) => {
                                    if (layout) setTiming({ layout });
                                }}
                            />
                            <div className="flex flex-col gap-1.5 text-ui">
                                <Label htmlFor="loop-time">Time on each slide (seconds)</Label>
                                <Input
                                    id="loop-time"
                                    type="number"
                                    min={1}
                                    step={1}
                                    className="w-32"
                                    disabled={!canEdit}
                                    value={loop.draft.defaultDisplayDurationMs / 1_000}
                                    onChange={(event) => {
                                        const seconds = Number.parseFloat(event.target.value);
                                        setTiming({
                                            defaultDisplayDurationMs: Math.max(
                                                1_000,
                                                Math.round(
                                                    (Number.isFinite(seconds) ? seconds : 0) * 1_000
                                                )
                                            )
                                        });
                                    }}
                                />
                            </div>
                            <div className="flex flex-col gap-1.5 text-ui">
                                <Label htmlFor="loop-pause">Pause between slides (seconds)</Label>
                                <Input
                                    id="loop-pause"
                                    type="number"
                                    min={0}
                                    step={0.5}
                                    className="w-32"
                                    disabled={!canEdit}
                                    value={loop.draft.defaultGapDurationMs / 1_000}
                                    onChange={(event) => {
                                        const seconds = Number.parseFloat(event.target.value);
                                        setTiming({
                                            defaultGapDurationMs: Math.max(
                                                0,
                                                Math.round(
                                                    (Number.isFinite(seconds) ? seconds : 0) * 1_000
                                                )
                                            )
                                        });
                                    }}
                                />
                            </div>
                            <div className="flex flex-col gap-1.5 text-ui">
                                <Label htmlFor="loop-gap-mode">During the pause</Label>
                                <select
                                    id="loop-gap-mode"
                                    className={field + ' disabled:opacity-45'}
                                    disabled={!canEdit}
                                    value={loop.draft.gapMode}
                                    onChange={(event) =>
                                        setTiming({
                                            gapMode:
                                                event.target.value === 'blank' ? 'blank' : 'hold'
                                        })
                                    }
                                >
                                    <option value="hold">Keep the last slide</option>
                                    <option value="blank">Show black</option>
                                </select>
                            </div>
                        </div>
                    </section>
                    <section aria-labelledby="h-plays" className="flex flex-col gap-2">
                        <SectionHead id="h-plays" title="Where and when it plays" />
                        <p className="max-w-160 text-text-2">
                            {approves
                                ? 'Times are part of the draft. Publish the loop to play them.'
                                : 'Ask for the displays and times you want. They are part of the draft: Operations approves them with the loop when you publish it.'}{' '}
                            Slides follow each project's current release.
                        </p>
                        <SchedulePlanner
                            loop={{
                                id: saved.id,
                                name: loop.name,
                                enabled: saved.enabled,
                                layout: loop.draft.layout,
                                entries: loop.draft.entries,
                                schedule: loop.draft.schedule
                            }}
                            displays={scheduling.data?.walls ?? []}
                            others={scheduling.data?.loops ?? []}
                            canEdit={canEdit && saving.kind !== 'stale'}
                            onChange={(schedule) =>
                                change((current) => ({
                                    ...current,
                                    draft: { ...current.draft, schedule }
                                }))
                            }
                        />
                    </section>
                </main>
            </div>
            <RenameDialog
                key={`rename:${dialog === 'rename'}`}
                open={dialog === 'rename'}
                onOpenChange={(open) => setDialog(open ? 'rename' : null)}
                name={loop.name}
                onSave={(name) => change((current) => ({ ...current, name }))}
            />
            <ShareDialog
                key={`share:${dialog === 'share'}`}
                open={dialog === 'share'}
                onOpenChange={(open) => setDialog(open ? 'share' : null)}
                owner={saved.createdBy}
                canManage={canManage}
                collaborators={loop.collaborators}
                onSave={(collaborators) => change((current) => ({ ...current, collaborators }))}
            />
            <ConfirmDialog
                open={dialog === 'delete'}
                onOpenChange={(open) => setDialog(open ? 'delete' : null)}
                title={`Delete ${saved.name}?`}
                description="The loop and its slide order are deleted. Projects and their releases stay."
                confirmLabel="Delete loop"
                pendingLabel="Deleting…"
                pending={remove_.isPending}
                danger
                onConfirm={() => remove_.mutate()}
            />
        </div>
    );
}

/** The loop playing at the wall's proportions, as the wall would show it. */
function Preview({
    loop,
    slideOf,
    selected,
    onShow
}: {
    loop: Loop;
    slideOf: (e: SignageSlideEntry) => Slide;
    selected: string | null;
    onShow: (id: string) => void;
}) {
    const entries = loop.draft.entries;
    const [playing, setPlaying] = useState(true);
    const [elapsed, setElapsed] = useState(0);
    const [shown, setShown] = useState(selected);
    if (shown !== selected) {
        setShown(selected);
        setElapsed(0);
    }
    const index = Math.max(
        0,
        entries.findIndex((e) => e.id === selected)
    );
    const current = entries[index];
    const seconds = current ? entrySeconds(loop.draft, current) : 0;
    const next = entries.length ? entries[(index + 1) % entries.length]! : null;
    useEffect(() => {
        if (!playing || !current) return;
        const tick = setInterval(() => setElapsed((t) => Math.min(t + 0.25, seconds)), 250);
        return () => clearInterval(tick);
    }, [playing, current, seconds]);
    // At the end of a slide's time the next one takes its turn.
    const done = playing && !!next && elapsed >= seconds;
    useEffect(() => {
        if (!done || !next) return;
        const turn = setTimeout(() => onShow(next.id), 0);
        return () => clearTimeout(turn);
    }, [done, next, onShow]);
    return (
        <section aria-labelledby="h-preview" className="flex flex-col gap-3">
            <SectionHead
                id="h-preview"
                title="Preview"
                aside={
                    <span className="font-mono text-text-2">
                        {loop.draft.layout.columns} × {loop.draft.layout.rows} ·{' '}
                        {loop.draft.layout.screenWidth} × {loop.draft.layout.screenHeight}
                    </span>
                }
            />
            <figure className="overflow-hidden rounded-stage border border-line">
                <figcaption className="sr-only">
                    {current ? `Preview: ${slideOf(current).title}` : 'Nothing to show'}
                </figcaption>
                {current ? (
                    <Poster key={current.id} slide={slideOf(current)} layout={loop.draft.layout} />
                ) : (
                    <div
                        className="grid place-items-center bg-stage text-on-stage-2"
                        style={{
                            aspectRatio: `${loop.draft.layout.columns * loop.draft.layout.screenWidth} / ${loop.draft.layout.rows * loop.draft.layout.screenHeight}`
                        }}
                    >
                        Nothing to show
                    </div>
                )}
            </figure>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <Button
                    variant="ghost"
                    size="icon-sm"
                    disabled={!current}
                    aria-label={playing ? 'Pause the preview' : 'Play the preview'}
                    onClick={() => setPlaying((p) => !p)}
                >
                    {playing ? <PauseIcon /> : <PlayIcon />}
                </Button>
                <span className="font-mono text-text-2">
                    {current ? `${index + 1} of ${entries.length}` : 'Not playing'}
                </span>
                <div className="h-1 min-w-24 flex-1 overflow-hidden rounded-full bg-line">
                    <div
                        className="h-full bg-text-2"
                        style={{
                            width: seconds ? `${Math.min(100, (elapsed / seconds) * 100)}%` : 0
                        }}
                    />
                </div>
                <span className="font-mono text-text-2">
                    {current ? `${Math.max(0, Math.ceil(seconds - elapsed))} s left` : '0 s'}
                </span>
                {next && entries.length > 1 ? (
                    <span className="flex min-w-0 items-center gap-2 text-text-2">
                        Next <span className="truncate text-text">{slideOf(next).title}</span>
                    </span>
                ) : null}
            </div>
        </section>
    );
}

function LoopTiles({
    loop,
    canEdit,
    slideOf,
    problems,
    selected,
    onSelect,
    onMove,
    onRemove,
    onDuration,
    onPause,
    onDropSlide
}: {
    loop: Loop;
    canEdit: boolean;
    slideOf: (e: SignageSlideEntry) => Slide;
    problems: Map<string, string>;
    selected: string | null;
    onSelect: (id: string) => void;
    onMove: (id: string, to: number) => void;
    onRemove: (id: string) => void;
    onDuration: (id: string, seconds: number) => void;
    onPause: (id: string, seconds: number | undefined) => void;
    onDropSlide: (projectId: string, slideId: string, at: number) => void;
}) {
    const entries = loop.draft.entries;
    const loopPause = loop.draft.defaultGapDurationMs / 1_000;
    const [over, setOver] = useState<number | null>(null);
    const drop = (e: React.DragEvent, at: number) => {
        e.preventDefault();
        setOver(null);
        const moving = e.dataTransfer.getData('application/x-vizzy-entry');
        if (moving) {
            const from = entries.findIndex((x) => x.id === moving);
            onMove(moving, from < at ? at - 1 : at);
            return;
        }
        const slide = e.dataTransfer.getData('application/x-vizzy-slide');
        if (slide) {
            const { projectId, slideId } = JSON.parse(slide) as {
                projectId: string;
                slideId: string;
            };
            onDropSlide(projectId, slideId, at);
        }
    };
    if (!entries.length)
        return (
            // Drop target only; the library tiles are buttons and add on click.
            // oxlint-disable-next-line jsx-a11y/no-static-element-interactions
            <div
                onDragOver={(e) => canEdit && e.preventDefault()}
                onDrop={(e) => drop(e, 0)}
                className="rounded-box border border-dashed border-line-2"
            >
                <EmptyState
                    bare
                    icon={StackIcon}
                    title="No slides yet"
                    body={
                        canEdit
                            ? 'Pick released slides on the left, or drag them here.'
                            : 'The owner has not added slides yet.'
                    }
                />
            </div>
        );
    return (
        // Clears the drop marker when a drag leaves the list; the tiles carry the keyboard moves.
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
        <ol
            aria-labelledby="h-loop"
            className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3"
            onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(null);
            }}
        >
            {entries.map((entry, i) => {
                const slide = slideOf(entry);
                const seconds = entrySeconds(loop.draft, entry);
                const pause =
                    entry.gapDurationMs === undefined ? undefined : entry.gapDurationMs / 1_000;
                const problem = problems.get(entry.id);
                return (
                    // Drop target only; Alt with the arrow keys and the tile menu move it too.
                    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
                    <li
                        key={entry.id}
                        className={cn(
                            'group/tile relative flex flex-col gap-1.5 rounded-ctl',
                            over === i && 'shadow-[-3px_0_0_var(--accent)]'
                        )}
                        onDragOver={(e) => {
                            if (!canEdit) return;
                            e.preventDefault();
                            const r = e.currentTarget.getBoundingClientRect();
                            setOver(e.clientX < r.left + r.width / 2 ? i : i + 1);
                        }}
                        onDrop={(e) => drop(e, over ?? i)}
                    >
                        <button
                            type="button"
                            draggable={canEdit}
                            onDragStart={(e) =>
                                e.dataTransfer.setData('application/x-vizzy-entry', entry.id)
                            }
                            onClick={() => onSelect(entry.id)}
                            onKeyDown={(e) => {
                                if (!canEdit || !e.altKey) return;
                                if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                                    e.preventDefault();
                                    onMove(entry.id, i - 1);
                                }
                                if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                                    e.preventDefault();
                                    onMove(entry.id, i + 1);
                                }
                            }}
                            aria-pressed={selected === entry.id}
                            aria-label={`${i + 1}. ${slide.title}, ${seconds} s.${canEdit ? ' Alt and arrow keys move it.' : ''}`}
                            className={cn(
                                'block overflow-hidden rounded-ctl border border-line outline-accent focus-visible:outline-2',
                                selected === entry.id && 'border-accent',
                                canEdit && 'cursor-grab active:cursor-grabbing'
                            )}
                        >
                            <Poster slide={slide} layout={loop.draft.layout} />
                        </button>
                        <div className="flex items-center gap-1">
                            <span className="w-6 font-mono text-text-2">{i + 1}</span>
                            <span className="min-w-0 flex-1 truncate text-ui" title={slide.title}>
                                {problem ? (
                                    <Status tone="warn" icon={WarningIcon}>
                                        {problem}
                                    </Status>
                                ) : (
                                    slide.title
                                )}
                            </span>
                            {canEdit ? (
                                <>
                                    <DropdownMenu>
                                        <DropdownMenuTrigger
                                            render={
                                                <Button
                                                    variant="outline"
                                                    size="xs"
                                                    aria-label={`Shown for ${seconds} ${seconds === 1 ? 'second' : 'seconds'}${pause === undefined ? '' : `, then a ${pause} s pause`}`}
                                                />
                                            }
                                        >
                                            {seconds} s{pause === undefined ? '' : ` + ${pause} s`}{' '}
                                            <CaretDownIcon />
                                        </DropdownMenuTrigger>
                                        <DropdownMenuContent align="end">
                                            <DropdownMenuRadioGroup
                                                value={String(seconds)}
                                                onValueChange={(v) =>
                                                    onDuration(entry.id, Number(v))
                                                }
                                            >
                                                {[...new Set([...DURATIONS, seconds])]
                                                    .sort((a, b) => a - b)
                                                    .map((n) => (
                                                        <DropdownMenuRadioItem
                                                            key={n}
                                                            value={String(n)}
                                                            closeOnClick
                                                        >
                                                            {n} s
                                                        </DropdownMenuRadioItem>
                                                    ))}
                                            </DropdownMenuRadioGroup>
                                            <DropdownMenuSeparator />
                                            <DropdownMenuGroup>
                                                <DropdownMenuLabel>Pause after</DropdownMenuLabel>
                                                <DropdownMenuRadioGroup
                                                    value={
                                                        pause === undefined ? 'loop' : String(pause)
                                                    }
                                                    onValueChange={(v) =>
                                                        onPause(
                                                            entry.id,
                                                            v === 'loop' ? undefined : Number(v)
                                                        )
                                                    }
                                                >
                                                    <DropdownMenuRadioItem
                                                        value="loop"
                                                        closeOnClick
                                                    >
                                                        The loop’s pause ({loopPause} s)
                                                    </DropdownMenuRadioItem>
                                                    {[
                                                        ...new Set([
                                                            ...PAUSES,
                                                            ...(pause === undefined ? [] : [pause])
                                                        ])
                                                    ]
                                                        .sort((a, b) => a - b)
                                                        .map((n) => (
                                                            <DropdownMenuRadioItem
                                                                key={n}
                                                                value={String(n)}
                                                                closeOnClick
                                                            >
                                                                {n} s
                                                            </DropdownMenuRadioItem>
                                                        ))}
                                                </DropdownMenuRadioGroup>
                                            </DropdownMenuGroup>
                                        </DropdownMenuContent>
                                    </DropdownMenu>
                                    <DropdownMenu>
                                        <DropdownMenuTrigger
                                            render={
                                                <Button
                                                    variant="ghost"
                                                    size="icon-sm"
                                                    aria-label={`Actions for ${slide.title}`}
                                                />
                                            }
                                        >
                                            <DotsThreeIcon />
                                        </DropdownMenuTrigger>
                                        <DropdownMenuContent align="end" className="w-48">
                                            <DropdownMenuItem
                                                disabled={i === 0}
                                                onClick={() => onMove(entry.id, i - 1)}
                                            >
                                                <ArrowLeftIcon /> Move earlier
                                            </DropdownMenuItem>
                                            <DropdownMenuItem
                                                disabled={i === entries.length - 1}
                                                onClick={() => onMove(entry.id, i + 1)}
                                            >
                                                <ArrowRightIcon /> Move later
                                            </DropdownMenuItem>
                                            <DropdownMenuSeparator />
                                            <DropdownMenuItem
                                                variant="destructive"
                                                onClick={() => onRemove(entry.id)}
                                            >
                                                <XIcon /> Remove
                                            </DropdownMenuItem>
                                        </DropdownMenuContent>
                                    </DropdownMenu>
                                </>
                            ) : (
                                <span className="font-mono text-text-2">{seconds} s</span>
                            )}
                        </div>
                    </li>
                );
            })}
        </ol>
    );
}

function RenameDialog({
    open,
    onOpenChange,
    name,
    onSave
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    name: string;
    onSave: (name: string) => void;
}) {
    const [value, setValue] = useState(name);
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent size="sm">
                <DialogHeader>
                    <DialogTitle>Rename loop</DialogTitle>
                </DialogHeader>
                <form
                    className="contents"
                    onSubmit={(e) => {
                        e.preventDefault();
                        if (!value.trim()) return;
                        onSave(value.trim());
                        onOpenChange(false);
                    }}
                >
                    <DialogBody>
                        <Field
                            id="loop-name"
                            label="Name"
                            help="Its slides and schedule stay as they are."
                        >
                            <Input
                                id="loop-name"
                                value={value}
                                maxLength={100}
                                onChange={(e) => setValue(e.target.value)}
                            />
                        </Field>
                    </DialogBody>
                    <DialogFooter>
                        <DialogClose render={<Button type="button" variant="outline" />}>
                            Cancel
                        </DialogClose>
                        <Button type="submit" disabled={!value.trim()}>
                            Save
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

function ShareDialog({
    open,
    onOpenChange,
    owner,
    canManage,
    collaborators,
    onSave
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    owner: string;
    canManage: boolean;
    collaborators: Loop['collaborators'];
    onSave: (collaborators: Loop['collaborators']) => void;
}) {
    const [people, setPeople] = useState(collaborators);
    const [email, setEmail] = useState('');
    const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent size="md">
                <DialogHeader>
                    <DialogTitle>Share loop</DialogTitle>
                </DialogHeader>
                <DialogBody className="flex flex-col gap-4">
                    <ul className="flex flex-col divide-y divide-line border-y border-line">
                        <li className="flex items-center gap-3 py-2">
                            <span className="min-w-0 flex-1 truncate">{owner}</span>
                            <span className="text-text-2">Owner</span>
                        </li>
                        {people.map((person) => (
                            <li key={person.email} className="flex items-center gap-3 py-2">
                                <span className="min-w-0 flex-1 truncate">{person.email}</span>
                                <select
                                    className="h-control rounded-ctl border border-line bg-field px-2"
                                    aria-label={`Role of ${person.email}`}
                                    disabled={!canManage}
                                    value={person.role}
                                    onChange={(e) =>
                                        setPeople((list) =>
                                            list.map((p) =>
                                                p.email === person.email
                                                    ? {
                                                          ...p,
                                                          role: e.target.value as
                                                              | 'viewer'
                                                              | 'editor'
                                                      }
                                                    : p
                                            )
                                        )
                                    }
                                >
                                    <option value="editor">Editor</option>
                                    <option value="viewer">Viewer</option>
                                </select>
                                {canManage ? (
                                    <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        aria-label={`Remove ${person.email}`}
                                        onClick={() =>
                                            setPeople((list) =>
                                                list.filter((p) => p.email !== person.email)
                                            )
                                        }
                                    >
                                        <XIcon />
                                    </Button>
                                ) : null}
                            </li>
                        ))}
                    </ul>
                    {canManage ? (
                        <form
                            className="flex items-end gap-2"
                            onSubmit={(e) => {
                                e.preventDefault();
                                const next = email.trim().toLowerCase();
                                if (
                                    !valid ||
                                    next === owner ||
                                    people.some((p) => p.email === next)
                                )
                                    return;
                                setPeople((list) => [...list, { email: next, role: 'editor' }]);
                                setEmail('');
                            }}
                        >
                            <Field id="share-email" label="Add a person" className="flex-1">
                                <Input
                                    id="share-email"
                                    type="email"
                                    placeholder="name@example.org"
                                    value={email}
                                    onChange={(e) => setEmail(e.target.value)}
                                />
                            </Field>
                            <Button type="submit" variant="outline" disabled={!valid}>
                                Add
                            </Button>
                        </form>
                    ) : (
                        <p className="text-text-2">Only the owner changes who it is shared with.</p>
                    )}
                </DialogBody>
                <DialogFooter>
                    <DialogClose render={<Button type="button" variant="outline" />}>
                        {canManage ? 'Cancel' : 'Close'}
                    </DialogClose>
                    {canManage ? (
                        <Button
                            onClick={() => {
                                onSave(people);
                                onOpenChange(false);
                            }}
                        >
                            Save
                        </Button>
                    ) : null}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
