import { CheckIcon, WarningIcon } from '@phosphor-icons/react';
import type { ProjectStage } from '@repo/db/documents';
import { Button } from '@repo/ui/components/button';
import { DialogBody, DialogFooter } from '@repo/ui/components/dialog';
import { useQueryClient } from '@tanstack/react-query';
import { useState, useRef, useEffect } from 'react';

import { toCssFilterString } from '~/lib/layerFilters';
import {
    consequences,
    impactLines,
    programSummary,
    publishChecks,
    type Impact
} from '~/lib/publicationImpact';
import { type ProgramInfo, type StageContent } from '~/lib/releaseChecks';
import { navigateSlide, type Placement } from '~/lib/slideNavigation';
import { TEXT_BASE_STYLE } from '~/lib/textRenderConfig';
import { LayerSchema, getLinePaths } from '~/lib/types';
import { workspace, type Tree } from '~/lib/workspaceClient';
import { $publishCommit } from '~/server/projects.fns';

import { MapWrapper } from './MapWrapper';
import { showPublished } from './publishedToast';
import { WallBackgroundCanvas } from './WallBackgroundCanvas';
import { WorkspaceFrame } from './WorkspaceFrame';

type Plan = {
    version: number;
    commit: string;
    contentRevision: number;
    content: StageContent;
    pinned: boolean;
    mutable: boolean;
    source: string;
    artifact: string;
    programs: (ProgramInfo & { path?: string; dependencies?: string[]; uses: string[] })[];
    impact?: Impact;
    published: string | null;
    comparison?: {
        artifact: string | null;
        source: string | null;
        changes: { action: string; label: string; from: string | null }[];
    };
    media?: { path: string; name: string; id: string; version: string }[];
    schedules: Record<string, number>;
    services?: import('~/lib/workspace').Settings['services'];
    boundTasks?: string[];
};
export function ComposedPreview({
    plan,
    project,
    stage,
    select
}: {
    select: (id: string) => void;
    plan: Pick<Plan, 'content' | 'commit' | 'artifact' | 'programs'>;
    project: string;
    stage: ProjectStage;
}) {
    const slides = plan.content.slides;
    const [placement, setPlacement] = useState<Placement>();
    const ref = useRef<HTMLDivElement>(null);
    const [scale, setScale] = useState(0);
    const layout = stage.layout;
    const [panel, setPanel] = useState(-1);
    const overview = panel < 0;
    const col = overview ? 0 : panel % layout.columns,
        row = overview ? 0 : Math.floor(panel / layout.columns);
    const width = (overview ? layout.columns : 1) * layout.screenWidth,
        height = (overview ? layout.rows : 1) * layout.screenHeight;
    const ratio = overview ? Math.min(1, 1920 / width, 1080 / height) : 1;
    const surface = {
        width: width * ratio,
        height: height * ratio,
        transform: 'scale(' + 1 / ratio + ')',
        transformOrigin: 'top left'
    };

    useEffect(() => {
        const el = ref.current;
        if (!el) return;
        const observer = new ResizeObserver(() =>
            setScale(Math.min(el.clientWidth / width, el.clientHeight / height))
        );
        observer.observe(el);
        return () => observer.disconnect();
    }, [width, height]);
    function jump(id: string) {
        const target = slides.find((s) => s.id === id);
        if (!target) return;
        select(id);
        setPlacement((last) =>
            navigateSlide(last, {
                slideId: id,
                commitId: plan.commit,
                program: target.program,
                navigation: {
                    launchId: plan.artifact,
                    sequence: (last?.event.sequence ?? 0) + 1,
                    effectiveAt: Date.now()
                }
            })
        );
    }
    useEffect(() => {
        if (slides.length) jump(slides[0].id);
    }, [plan.commit]);
    const slide = slides.find((s) => s.id === placement?.event.current.id);
    const context = {
        layout: overview
            ? {
                  columns: 1,
                  rows: 1,
                  screenWidth: Math.round(width * ratio),
                  screenHeight: Math.round(height * ratio)
              }
            : layout,
        row,
        col
    };
    const props = { project, preview: plan.artifact, context, slide: placement?.event };
    const has = (kind: string) =>
        plan.programs.some((p) => p.kind === kind && p.name === 'Project');
    return (
        <>
            <div className="flex flex-wrap gap-1">
                <select
                    aria-label="Review screen"
                    className="rounded border bg-bg px-2 text-xs"
                    value={panel}
                    onChange={(e) => setPanel(Number(e.target.value))}
                >
                    <option value={-1}>Display overview · scaled</option>
                    {Array.from({ length: layout.columns * layout.rows }, (_, i) => (
                        <option value={i} key={i}>
                            Column {(i % layout.columns) + 1} · Row{' '}
                            {Math.floor(i / layout.columns) + 1}
                        </option>
                    ))}
                </select>
                {slides.map((s, index) => (
                    <Button
                        key={s.id}
                        size="xs"
                        variant={slide === s ? 'default' : 'outline'}
                        onClick={() => jump(s.id)}
                    >
                        {index + 1} · {s.name}
                    </Button>
                ))}
            </div>
            <div className="relative h-[32vh] overflow-hidden rounded-md bg-neutral-950" ref={ref}>
                <div
                    key={panel}
                    className="absolute origin-top-left overflow-hidden bg-black"
                    style={{
                        width,
                        height,
                        left: '50%',
                        top: '50%',
                        transform: 'scale(' + scale + ') translate(-50%,-50%)'
                    }}
                >
                    {placement?.name && (
                        <div className="absolute" style={surface}>
                            <WorkspaceFrame
                                key={placement.key}
                                {...props}
                                entry={'slide/' + placement.name}
                            />
                        </div>
                    )}
                    {slide?.program?.kind === 'builtin' && (
                        <WallBackgroundCanvas
                            background={slide.program}
                            col={col}
                            row={row}
                            layout={context.layout}
                            getNow={Date.now}
                        />
                    )}
                    {slide?.layers.map((raw) => {
                        const parsed = LayerSchema.safeParse(raw);
                        if (!parsed.success) return null;
                        const layer = parsed.data,
                            c = layer.config;
                        if (!c.visible) return null;
                        const key = slide.id + '-' + layer.numericId;
                        return (
                            <div
                                key={key}
                                className="absolute"
                                style={{
                                    width: c.width,
                                    height: c.height,
                                    left: c.cx - c.width / 2 - col * layout.screenWidth,
                                    top: c.cy - c.height / 2 - row * layout.screenHeight,
                                    zIndex: c.zIndex,
                                    filter: toCssFilterString(c.filters),
                                    transform:
                                        'rotate(' +
                                        c.rotation +
                                        'deg) scale(' +
                                        c.scaleX +
                                        ',' +
                                        c.scaleY +
                                        ')'
                                }}
                            >
                                {layer.type === 'web' && layer.url.startsWith('vizzy:') ? (
                                    <WorkspaceFrame
                                        {...props}
                                        context={{ ...context, parameters: layer.programValues }}
                                        entry={layer.url.slice(6)}
                                    />
                                ) : layer.type === 'image' ? (
                                    <img className="size-full" src={layer.url} alt="" />
                                ) : layer.type === 'video' ? (
                                    <video className="size-full" muted controls src={layer.url} />
                                ) : layer.type === 'text' ? (
                                    <div
                                        style={TEXT_BASE_STYLE}
                                        dangerouslySetInnerHTML={{ __html: layer.textHtml }}
                                    />
                                ) : layer.type === 'shape' ? (
                                    <div
                                        className="size-full"
                                        style={{
                                            background: layer.fill,
                                            border:
                                                layer.strokeWidth + 'px solid ' + layer.strokeColor,
                                            borderRadius:
                                                layer.shape === 'oval' ? '50%' : layer.cornerRadius
                                        }}
                                    />
                                ) : layer.type === 'map' ? (
                                    <MapWrapper
                                        projectId={project}
                                        layer={layer}
                                        className="size-full"
                                    />
                                ) : layer.type === 'line' ? (
                                    <svg className="size-full overflow-visible">
                                        {getLinePaths(layer).map((line, i) => (
                                            <polyline
                                                key={i}
                                                fill="none"
                                                stroke={layer.strokeColor}
                                                strokeWidth={layer.strokeWidth}
                                                points={line.join(' ')}
                                            />
                                        ))}
                                    </svg>
                                ) : (
                                    <span className="text-white">
                                        {layer.type} · Preview unavailable
                                    </span>
                                )}
                            </div>
                        );
                    })}
                    {has('application') && (
                        <div
                            style={surface}
                            className="pointer-events-none absolute top-0 left-0 z-[1000001]"
                        >
                            <WorkspaceFrame {...props} entry="application/Project" />
                        </div>
                    )}
                </div>
            </div>
            {has('controller') && (
                <div className="h-64">
                    <WorkspaceFrame {...props} controller entry="controller/Project" />
                </div>
            )}
        </>
    );
}
/**
 * The Preview step of Publish for a version with code (rows 7 and 8): the whole display and each
 * screen on the left, and beside it the checks, what changes for whom and the code in the release.
 * It fills the Publish dialog's body and footer, so publishing stays in one dialog.
 */
export function ReleaseReview({
    project,
    stage,
    commit,
    branch,
    versionName,
    current,
    onBack,
    onBusy,
    onClose
}: {
    branch?: string;
    project: string;
    stage: ProjectStage;
    commit: string;
    /** The version as people name it, and the release in the Gallery now, if any. */
    versionName: string;
    current: string | null;
    onBack: () => void;
    /** Whether a step is running, so the dialog isn't closed in the middle of it. */
    onBusy: (busy: boolean) => void;
    onClose: () => void;
}) {
    const source = branch ? project + ':' + branch : project;
    type Target = { wall: string; name: string; revision: number; occupied: boolean };
    const queryClient = useQueryClient();
    const [targets, setTargets] = useState<Target[]>([]);
    const [wall, setWall] = useState(''),
        [active, setActive] = useState(''),
        [token, setToken] = useState('');
    const [plan, setPlan] = useState<Plan>(),
        [step, setStep] = useState('Opening the project’s code'),
        [error, setError] = useState('');
    const [requestId] = useState(() => crypto.randomUUID());
    const [saved, setSaved] = useState(''),
        [pinned, setPinned] = useState(false);

    async function load() {
        setError('');
        setPlan(undefined);
        setStep('Checking source and presentation');
        try {
            const tree = await workspace<Tree>(source, 'tree');
            setStep('Preparing the code on your slides');
            const next = await workspace<Plan>(source, 'review', 'POST', {
                version: tree.version,
                stageCommit: commit
            });
            setTargets(await workspace<Target[]>(source, 'preview-walls').catch(() => []));
            setPlan(next);
            setSaved(next.mutable ? '' : commit);
            setPinned(next.pinned);
        } catch (e) {
            setError((e as Error).message);
        } finally {
            setStep('');
        }
    }
    useEffect(() => {
        void load();
    }, []);
    useEffect(() => onBusy(!!step), [step, onBusy]);
    async function snapshot(plan: Plan) {
        if (saved) return saved;
        setStep('Saving this version');
        const { id } = await workspace<{ id: string }>(source, 'freeze', 'POST', {
            stageCommit: commit,
            contentRevision: plan.contentRevision,
            requestId,
            version: plan.version
        });
        setSaved(id);
        return id;
    }
    async function preview() {
        const target = targets.find((t) => t.wall === wall);
        if (!plan || !target || !active) return;
        if (
            !token &&
            !window.confirm(
                'Show this slide on ' +
                    target.name +
                    ' for 5 minutes? ' +
                    (target.occupied
                        ? 'Something is showing there. A Gallery in the room is asked first, and what it shows comes back after 5 minutes.'
                        : 'The display will show the selected slide.')
            )
        )
            return;
        setError('');
        try {
            const id = await snapshot(plan);
            setStep(
                token
                    ? 'Stopping the try-out'
                    : target.occupied
                      ? 'Asking the room on ' + target.name
                      : 'Preparing the try-out'
            );
            const result = await workspace<{ token?: string }>(source, 'wall-preview', 'POST', {
                commit: id,
                wall,
                artifact: plan.artifact,
                revision: target.revision,
                slide: active,
                token: token || undefined
            });
            setToken(result.token ?? '');
            if (!result.token) setTargets(await workspace<Target[]>(source, 'preview-walls'));
        } catch (e) {
            setError((e as Error).message);
            if ((e as Error).message === 'Preview has ended') setToken('');
        } finally {
            setStep('');
        }
    }
    async function publish() {
        if (!plan) return;
        if (
            plan.impact?.primary &&
            plan.impact.incompatible.length &&
            !window.confirm(
                plan.impact.incompatible.join(', ') +
                    ' will lose its saved state, because the new code can’t read it. Going back to an earlier release won’t bring it back.'
            )
        )
            return;
        setError('');
        try {
            const id = await snapshot(plan);
            if (!pinned) {
                setStep('Locking in this code for the release');
                await workspace(source, 'releases', 'POST', {
                    stageCommit: id,
                    version: plan.version,
                    artifact: plan.artifact
                });
                setPinned(true);
            }
            setStep('Publishing');
            await $publishCommit({
                data: {
                    projectId: project,
                    stageId: stage.id,
                    commitId: id,
                    expectedPublished: plan.published,
                    expectedPrimary: plan.impact?.primary
                }
            });
            // Releases and every other view of the project show the new release at once.
            showPublished(queryClient, {
                projectId: project,
                stageId: stage.id,
                now: id,
                before: plan.published ?? null
            });
            onClose();
        } catch (e) {
            setError((e as Error).message);
        } finally {
            setStep('');
        }
    }
    const checks = plan
        ? publishChecks({
              slides: plan.content.slides.length,
              programs: plan.programs.length,
              incompatible: plan.impact?.incompatible
          })
        : [];
    const changes = plan
        ? consequences({
              version: versionName,
              current,
              impact: plan.impact ? impactLines(plan.impact) : null
          })
        : [];
    return (
        <>
            <DialogBody className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
                <div className="flex min-w-0 flex-col gap-3">
                    <p className="text-text-2">
                        Preview · only you see it. It has no live data, so live data doesn’t appear
                        and controller buttons don’t work.
                    </p>
                    {plan && (
                        <ComposedPreview
                            select={setActive}
                            plan={plan}
                            project={project}
                            stage={stage}
                        />
                    )}
                    {plan && targets.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2">
                            <select
                                className="rounded border bg-bg p-1 text-sm"
                                aria-label="Display to try it on"
                                disabled={!!step || !!token}
                                value={wall}
                                onChange={(e) => setWall(e.target.value)}
                            >
                                <option value="">Choose a display</option>
                                {targets.map((t) => (
                                    <option key={t.wall} value={t.wall}>
                                        {t.name}
                                        {t.occupied ? ' (in use)' : ''}
                                    </option>
                                ))}
                            </select>
                            <Button
                                size="sm"
                                variant="outline"
                                disabled={!wall || !!step || !active}
                                onClick={preview}
                            >
                                {token
                                    ? 'Stop trying on the display'
                                    : 'Try this slide on the display'}
                            </Button>
                            {token && (
                                <small>
                                    If you close this, the display keeps showing it for up to 5
                                    minutes.
                                </small>
                            )}
                        </div>
                    )}
                    {step && (
                        <output className="block">
                            <progress className="mr-3" />
                            {step}…
                        </output>
                    )}
                    {error && (
                        <p role="alert" className="text-sm text-err">
                            {error}
                        </p>
                    )}
                </div>
                {plan && (
                    <div className="flex min-w-0 flex-col gap-3 text-sm">
                        <CheckList checks={checks} />
                        <ChangeList lines={changes} />
                        <p>
                            {pinned
                                ? 'This release is already published.'
                                : 'Publishing makes this a new release.'}
                        </p>
                        {plan.comparison && (
                            <section className="space-y-1 rounded-md border p-3 text-sm">
                                <h3 className="font-medium">Changes since the current release</h3>
                                {plan.comparison.artifact ? (
                                    <details className="text-xs text-text-2">
                                        <summary className="cursor-pointer">
                                            Technical details
                                        </summary>
                                        {'Source ' +
                                            plan.comparison.source?.slice(0, 10) +
                                            ' · Build ' +
                                            plan.comparison.artifact.slice(0, 12)}
                                    </details>
                                ) : (
                                    <p className="text-xs text-text-2">Slides only, no code</p>
                                )}
                                {plan.pinned && (
                                    <p>
                                        Going back to this release means new Gallery launches and
                                        scheduled tasks use its code. Displays already showing,
                                        saved data and your current edits are unchanged.
                                    </p>
                                )}
                                {plan.comparison.changes.length ? (
                                    <ul className="max-h-36 overflow-auto">
                                        {plan.comparison.changes.map((change, i) => (
                                            <li key={i}>
                                                <strong>{change.action}</strong>{' '}
                                                {change.from && change.from !== change.label
                                                    ? change.from + ' → '
                                                    : ''}
                                                {change.label}
                                            </li>
                                        ))}
                                    </ul>
                                ) : (
                                    <p>Nothing has changed since the current release.</p>
                                )}
                            </section>
                        )}
                        <div className="rounded-md border p-3">
                            {!!plan.media?.length && (
                                <section aria-label="Media available to code" className="mt-3">
                                    <h3 className="font-medium">Media available to code</h3>
                                    <p className="text-xs">
                                        The project’s code can use these files, in every available
                                        size.
                                    </p>
                                    <ul>
                                        {plan.media.map((item) => (
                                            <li className="border-b py-1 break-all" key={item.path}>
                                                <code>{item.path}</code> · {item.name} ·{' '}
                                                <span title={item.version}>
                                                    Version {item.version.slice(0, 12)}
                                                </span>
                                            </li>
                                        ))}
                                    </ul>
                                </section>
                            )}
                            <h3 className="mt-3 font-medium">Code in this release</h3>
                            {plan.programs.map((p) => (
                                <details key={p.kind + '/' + p.name} className="border-b py-1">
                                    <summary className="cursor-pointer">
                                        {programSummary(p)}
                                    </summary>
                                    <div className="pl-4 text-xs">
                                        <code>{p.path}</code>
                                        {p.uses.map((use, i) => (
                                            <p key={i}>{use}</p>
                                        ))}
                                        <p>
                                            {p.dependencies === undefined
                                                ? 'Couldn’t list which files this code uses'
                                                : p.dependencies.length
                                                  ? 'Imports ' + p.dependencies.join(', ')
                                                  : 'No local imports'}
                                        </p>
                                    </div>
                                </details>
                            ))}
                            {Object.entries(plan.services ?? {}).map(([name, s]) => (
                                <p key={name}>
                                    Service {name} ·{' '}
                                    {s.mode === 'always' ? 'always running' : 'on demand'} · version{' '}
                                    {s.version}
                                    {s.warm ? ' · backup ready' : ''} · Gallery presentation only
                                </p>
                            ))}{' '}
                            {Object.keys(plan.schedules).length > 0 && (
                                <p className="mt-2 font-medium">
                                    Publishing enables{' '}
                                    {Object.entries(plan.schedules)
                                        .map(
                                            ([name, n]) =>
                                                name +
                                                ' every ' +
                                                n +
                                                ' seconds' +
                                                (plan.boundTasks?.includes(name)
                                                    ? ' (also while shown on a display from the editor)'
                                                    : '')
                                        )
                                        .join(', ')}
                                </p>
                            )}
                            <details className="mt-3 text-xs text-text-2">
                                <summary className="cursor-pointer">Technical details</summary>
                                <span className="font-mono">
                                    Source {plan.source.slice(0, 10)} · Build{' '}
                                    {plan.artifact.slice(0, 12)}
                                </span>
                            </details>
                        </div>
                    </div>
                )}
            </DialogBody>
            <DialogFooter>
                <Button variant="outline" disabled={!!step || !!token} onClick={onBack}>
                    Back
                </Button>
                {error && (
                    <Button variant="outline" disabled={!!step || !!token} onClick={load}>
                        Check again
                    </Button>
                )}
                {plan && (
                    <Button disabled={!!step || !!token} onClick={publish}>
                        {plan.pinned && plan.published
                            ? 'Go back to this release'
                            : pinned
                              ? 'Publish this version'
                              : 'Publish'}
                    </Button>
                )}
            </DialogFooter>
        </>
    );
}

/** What a release passed, with a tick, and what it warns about (row 7). */
export function CheckList({ checks }: { checks: { ok: boolean; text: string }[] }) {
    return (
        <ul aria-label="Checks" className="flex flex-col gap-1">
            {checks.map((c) => (
                <li key={c.text} className={c.ok ? 'flex gap-2' : 'flex gap-2 text-warn'}>
                    {c.ok ? (
                        <CheckIcon aria-label="Passed" className="mt-0.5 shrink-0" />
                    ) : (
                        <WarningIcon aria-label="Warning" className="mt-0.5 shrink-0" />
                    )}
                    {c.text}
                </li>
            ))}
        </ul>
    );
}

/** What publishing changes, and for whom (row 7). */
export function ChangeList({ lines }: { lines: string[] }) {
    return (
        <section aria-label="What changes" className="rounded-md border p-3">
            <h3 className="font-medium">What changes, and for whom</h3>
            <ul className="mt-1 flex list-disc flex-col gap-1 pl-5">
                {lines.map((line) => (
                    <li key={line}>{line}</li>
                ))}
            </ul>
        </section>
    );
}
