import {
    ArchiveIcon,
    ArrowCounterClockwiseIcon,
    DotsThreeIcon,
    EyeIcon,
    GitBranchIcon,
    GitMergeIcon,
    LockSimpleIcon,
    PencilSimpleIcon,
    PlusIcon
} from '@phosphor-icons/react';
import { authQueryOptions } from '@repo/auth/tanstack/queries';
import { Button } from '@repo/ui/components/button';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { DateDisplay } from '@repo/ui/components/date-display';
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle
} from '@repo/ui/components/dialog';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger
} from '@repo/ui/components/dropdown-menu';
import { EmptyState, ErrorNotice } from '@repo/ui/components/feedback';
import { Field, fieldDescription } from '@repo/ui/components/field';
import { Input } from '@repo/ui/components/input';
import { PageHead, SectionHead } from '@repo/ui/components/page-head';
import { Skeleton } from '@repo/ui/components/skeleton';
import { Tabs, TabsList, TabsTrigger } from '@repo/ui/components/tabs';
import { WallGlyph } from '@repo/ui/components/wall-glyph';
import { cn } from '@repo/ui/lib/utils';
import {
    useMutation,
    useQueries,
    useQuery,
    useQueryClient,
    useSuspenseQuery
} from '@tanstack/react-query';
import { createFileRoute, Link, useLocation, useNavigate } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { toast } from 'sonner';

import { MergeConflictCard } from '~/components/MergeConflictCard';
import { NewTabLink } from '~/components/NewTabLink';
import { PublishDialog, UnpublishDialog, useMayPublish } from '~/components/PublishDialog';
import {
    STUDIO_PAGE,
    useBranches,
    useCreateBranch,
    useStudioFormat
} from '~/components/StudioShell';
import { VersionComparison } from '~/components/VersionComparison';
import { VersionFigures } from '~/components/VersionFigures';
import { WorkspaceActivity } from '~/components/WorkspaceActivity';
import { WorkspaceGit } from '~/components/WorkspaceGit';
import {
    aheadDetail,
    aheadOf,
    branchState,
    codeVersion,
    divergenceDetail,
    experimentActions,
    mergedMessage,
    shortCommit,
    type BranchDivergence
} from '~/lib/branchState';
import { suggestExperimentName } from '~/lib/experimentName';
import type { ReviewState, ConflictItem, ReviewChoice } from '~/lib/mergeReview';
import { canEditIn, formatLabel, projectRoleOf } from '~/lib/projectRole';
import { editLink } from '~/lib/studioLinks';
import {
    publishedVersion,
    includesRelease,
    releaseName,
    versionName,
    versionsOf,
    type Version
} from '~/lib/versions';
import { changeBranchRef, workspace, type SourceBranch, type Tree } from '~/lib/workspaceClient';
import { z } from '~/lib/zod';
import { $createBranchHead, $getPublishRequest } from '~/server/projects.fns';
import { commitsQueryOptions, projectQueryOptions } from '~/server/projects.queries';
import type { deployment } from '~/server/workspace/deployment';
import type { deploymentOverview } from '~/server/workspace/deploymentOverview';

export const Route = createFileRoute('/_auth/quarry/projects/$projectId/versions')({
    // From an *Ask to publish* email: the Publish sheet opens on the request (row 8).
    validateSearch: z.object({
        publish: z.string().optional().catch(undefined),
        request: z
            .string()
            .regex(/^[a-f0-9]{24}$/)
            .optional()
            .catch(undefined)
    }),
    loader: async ({ context, params }) => {
        const project = await context.queryClient.query({
            ...projectQueryOptions(params.projectId),
            staleTime: 'static'
        });
        return { projectName: project?.name ?? 'Project' };
    },
    component: Versions,
    head: ({ loaderData }) => ({
        meta: [{ title: `Versions · ${loaderData?.projectName ?? 'Project'} · Vizzy Studio` }]
    })
});

/**
 * Versions (S12, S13): releases on top, one per format, then branches and the chosen branch's
 * history; Local development in its own tab (decision 61). Publishing points a format's release
 * at a version; it never moves a branch (decisions 2, 15, 23).
 */
function Versions() {
    const { projectId } = Route.useParams();
    const hash = useLocation({ select: (l) => l.hash });
    const navigate = useNavigate();
    const tab = hash === 'git' ? 'git' : 'history';
    return (
        <div className={cn(STUDIO_PAGE, 'flex flex-col gap-8')}>
            <PageHead title="Versions" />
            <Tabs
                value={tab}
                onValueChange={(value) =>
                    void navigate({
                        to: '.',
                        search: (old: Record<string, unknown>) => old,
                        hash: value === 'git' ? 'git' : undefined,
                        replace: true
                    })
                }
            >
                <TabsList>
                    <TabsTrigger value="history">Experiments and history</TabsTrigger>
                    <TabsTrigger value="git">Work on your computer</TabsTrigger>
                </TabsList>
            </Tabs>
            {tab === 'git' ? (
                <LocalDevelopment projectId={projectId} />
            ) : (
                <History projectId={projectId} />
            )}
        </div>
    );
}

function History({ projectId }: { projectId: string }) {
    const { data: project } = useSuspenseQuery(projectQueryOptions(projectId));
    const { data: user } = useSuspenseQuery(authQueryOptions());
    const { branch } = Route.useSearch();
    const navigate = useNavigate();
    const stageId = useStudioFormat(project);
    const stage = project.stages.find((s) => s.id === stageId)!;
    const editor = canEditIn(project, user);
    const branches = useBranches(projectId);
    const commits = useQuery(commitsQueryOptions(projectId, stageId));
    const versions = commits.data ? versionsOf(commits.data, stage) : [];
    const [creating, setCreating] = useState(false);
    const review = project.formatReview;
    const cache = useQueryClient();
    const confirm = useMutation({
        mutationFn: () => workspace(projectId, 'confirm-formats', 'POST', review?.formats),
        onSuccess: () =>
            cache.invalidateQueries({ queryKey: projectQueryOptions(projectId).queryKey }),
        onError: (err) => toast.error(err.message)
    });
    const divergence = useQuery({
        queryKey: ['workspace-divergence', projectId, stageId],
        queryFn: () =>
            workspace<BranchDivergence[]>(
                projectId,
                'divergence?format=' + encodeURIComponent(stageId)
            ),
        enabled: editor,
        retry: false
    });
    const against = new Map((divergence.data ?? []).map((d) => [d.key, d]));
    const all = branches.data ?? [];
    const [showArchived, setShowArchived] = useState(false);
    const current = all.find((b) => b.key === (branch ?? ''));
    // Merged and archived experiments stay out of the way until asked for (decision 15).
    const rows = all.filter((b) => showArchived || !b.archived || b.key === current?.key);
    const archivedCount = all.filter((b) => b.archived).length;
    const choose = (key: string) =>
        void navigate({
            to: '.',
            search: (old: Record<string, unknown>) => ({ ...old, branch: key || undefined })
        });

    return (
        <>
            {review && !review.by && projectRoleOf(project, user) === 'owner' && (
                <section
                    className="flex flex-col gap-3 rounded-lg border p-4"
                    aria-label="Review imported formats"
                >
                    <h2 className="font-semibold">Do these formats belong to one presentation?</h2>
                    <p>
                        The upgrade kept each stage and its release history. New versions save all
                        active formats together. You can still publish each format separately.
                    </p>
                    <ul className="list-disc ps-5">
                        {review.formats.map((id) => {
                            const s = project.stages.find((f) => f.id === id);
                            return (
                                <li key={id}>
                                    {s
                                        ? (s.name || id) +
                                          ' · ' +
                                          formatLabel(s.layout) +
                                          (s.archivedAt ? ' (archived)' : '')
                                        : id}
                                </li>
                            );
                        })}
                    </ul>
                    <p>
                        If they are separate presentations, leave this reminder open while you
                        review them. Confirming only dismisses the reminder.
                    </p>
                    <button
                        type="button"
                        className="self-start rounded-full border px-4 py-2"
                        disabled={confirm.isPending}
                        onClick={() => confirm.mutate()}
                    >
                        Confirm these formats belong together
                    </button>
                </section>
            )}
            <Releases projectId={projectId} />
            {editor && (
                <div className="flex justify-end">
                    <VersionComparison
                        project={projectId}
                        branch={branch ?? ''}
                        branches={all}
                        formats={project.stages}
                    />
                </div>
            )}
            <section
                aria-labelledby="branches"
                className="grid gap-8 lg:grid-cols-[18rem_minmax(0,1fr)]"
            >
                <div className="min-w-0">
                    <SectionHead
                        id="branches"
                        title="Main and experiments"
                        aside={
                            editor && (
                                <Button variant="ghost" size="sm" onClick={() => setCreating(true)}>
                                    <PlusIcon /> New experiment
                                </Button>
                            )
                        }
                    />
                    {branches.isPending ? (
                        <Skeleton className="h-40" />
                    ) : branches.isError ? (
                        <p className="text-text-2">
                            Only editors can see experiments. Ask an owner if you need to.
                        </p>
                    ) : (
                        <ul className="flex flex-col gap-1" aria-label="Main and experiments">
                            {rows.map((b) => (
                                <li key={b.key}>
                                    <button
                                        type="button"
                                        aria-current={b.key === current?.key ? 'true' : undefined}
                                        onClick={() => choose(b.key)}
                                        className={cn(
                                            'flex w-full flex-col gap-0.5 rounded-ctl px-3 py-2 text-left hover:bg-hover aria-[current=true]:bg-press touch-only:min-h-touch',
                                            b.archived && 'text-text-2'
                                        )}
                                    >
                                        <span className="flex items-center gap-2">
                                            <GitBranchIcon
                                                className="size-4 shrink-0"
                                                aria-hidden
                                            />
                                            <span className="min-w-0 flex-1 truncate font-mono">
                                                {b.name}
                                            </span>
                                            {!b.key ? (
                                                <span
                                                    className="inline-flex items-center gap-1 text-text-2"
                                                    title="Main can't be renamed or archived. Pushes must build on its latest commit."
                                                >
                                                    <LockSimpleIcon aria-hidden /> Main
                                                </span>
                                            ) : b.archived ? (
                                                <span className="text-text-2">Archived</span>
                                            ) : null}
                                        </span>
                                        <span
                                            className="pl-6 text-text-2"
                                            title={
                                                against.get(b.key) &&
                                                divergenceDetail(against.get(b.key)!)
                                            }
                                        >
                                            {branchState(
                                                b,
                                                against.get(b.key),
                                                versions.some(
                                                    (v) =>
                                                        v.working &&
                                                        v.unsaved &&
                                                        (v.workspaceBranch ?? '') === b.key
                                                )
                                            )}
                                            {b.archiveReview && (
                                                <span className="block">
                                                    If unused and unchanged, this experiment may be
                                                    archived after{' '}
                                                    <DateDisplay
                                                        value={b.archiveReview}
                                                        fallback=""
                                                    />
                                                    . Open it to keep working.
                                                </span>
                                            )}
                                        </span>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    )}
                    {archivedCount > 0 && (
                        <label className="mt-2 flex items-center gap-2 px-3 text-text-2">
                            <input
                                type="checkbox"
                                checked={showArchived}
                                onChange={(e) => setShowArchived(e.target.checked)}
                            />
                            Show archived ({archivedCount})
                        </label>
                    )}
                </div>
                <div className="min-w-0">
                    {branch && branches.isSuccess && !current && (
                        <ErrorNotice
                            title="Experiment unavailable"
                            body="Select an experiment or main to see its history."
                        />
                    )}
                    {current && (
                        <BranchHistory
                            key={current.key}
                            projectId={projectId}
                            branch={current}
                            divergence={against.get(current.key)}
                            onMerged={() => choose('')}
                            stageId={stageId}
                            versions={versions.filter(
                                (v) =>
                                    (v.workspaceBranch ?? '') === current.key &&
                                    // The shared draft shows only when it differs from the last version.
                                    (!v.working || v.unsaved)
                            )}
                            loading={commits.isPending}
                            editor={editor}
                        />
                    )}
                </div>
            </section>
            {creating && (
                <NewBranch
                    projectId={projectId}
                    onClose={(key) => {
                        setCreating(false);
                        if (key) choose(key);
                    }}
                />
            )}
        </>
    );
}

type Deployment = ReturnType<typeof deploymentOverview<Awaited<ReturnType<typeof deployment>>>>;

/** Releases on top (decision 61): each format's release, with Preview, Publish and Unpublish. */
function Releases({ projectId }: { projectId: string }) {
    const { branch } = Route.useSearch();
    const { data: project } = useSuspenseQuery(projectQueryOptions(projectId));
    const { data: user } = useSuspenseQuery(authQueryOptions());
    const mayPublish = useMayPublish();
    const editor = canEditIn(project, user);
    const [fixing, setFixing] = useState<Version>();
    const search = Route.useSearch();
    const asked = useQuery({
        queryKey: ['publish-request', projectId, search.request],
        queryFn: () => $getPublishRequest({ data: { projectId, requestId: search.request! } }),
        enabled: mayPublish && !!search.request
    }).data;
    const [dismissed, setDismissed] = useState(false);
    const [releaseTarget, setReleaseTarget] = useState<string>();
    const [chosenFormat, setPublishing] = useState<string>();
    const publishing = chosenFormat ?? (asked && !dismissed ? asked.stageId : undefined);
    const [unpublishing, setUnpublishing] = useState<string>();
    const runtime = useQuery({
        queryKey: ['workspace-runtime', projectId],
        queryFn: () => workspace<Deployment>(projectId, 'runtime'),
        retry: false
    });
    const stages = project.stages.filter((s) => !s.archivedAt).sort((a, b) => a.order - b.order);
    // Every published format's own versions name its release, not only the selected format's.
    const commits = useQueries({
        queries: stages.map((stage) => ({
            ...commitsQueryOptions(projectId, stage.id),
            enabled: !!stage.publishedCommitId && !project.customRenderUrl
        }))
    });
    return (
        <section aria-labelledby="releases">
            <SectionHead id="releases" title="Releases" />
            {asked && dismissed && (
                <output className="mb-3 flex flex-wrap items-center gap-3 rounded-box border border-line px-4 py-3">
                    <span className="flex-1">
                        {asked.from} asked you to publish {asked.version ?? 'this project'} of{' '}
                        {stages.find((s) => s.id === asked.stageId)?.name ?? 'a format'}.
                    </span>
                    <Button variant="outline" onClick={() => setDismissed(false)}>
                        Publish…
                    </Button>
                </output>
            )}
            <ul className="divide-y divide-line rounded-box border border-line">
                {stages.map((stage, index) => {
                    const published = stage.publishedCommitId;
                    const version = publishedVersion(stage, commits[index]?.data);
                    const missing =
                        version?.workspaceBranch &&
                        includesRelease(
                            commits[index]?.data ?? [],
                            stage.headCommitId,
                            version.id
                        ) !== true;
                    const naming =
                        !!published && !project.customRenderUrl && !!commits[index]?.isPending;
                    const walls =
                        runtime.data?.walls.filter((w) => w.commit === published).length ?? 0;
                    return (
                        <li
                            key={stage.id}
                            className="flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3"
                        >
                            <WallGlyph
                                wall={stage.layout}
                                boxed
                                label={
                                    stage.layout.columns * stage.layout.rows === 1
                                        ? '1 screen'
                                        : `${formatLabel(stage.layout)} screens`
                                }
                            />
                            <span className="flex min-w-40 flex-col">
                                <span className="font-medium">{stage.name}</span>
                                <span className="font-mono text-text-2">
                                    {formatLabel(stage.layout)}
                                </span>
                            </span>
                            <span className="flex min-w-40 flex-1 flex-col">
                                <span>
                                    {!published ? (
                                        'Not published yet'
                                    ) : naming ? (
                                        <Skeleton className="h-4 w-40" />
                                    ) : project.customRenderUrl || !version ? (
                                        'Published'
                                    ) : (
                                        releaseName(version) + ' in the Gallery'
                                    )}
                                </span>
                                <span className="text-text-2">
                                    {!published
                                        ? 'Visitors can’t choose it in the Gallery until you publish.'
                                        : walls
                                          ? `Showing on ${walls} ${walls === 1 ? 'display' : 'displays'} now`
                                          : 'Not showing on any display right now'}
                                    {missing && (
                                        <span className="block">
                                            A new release from main may leave out these changes.
                                            Check Compare versions first.
                                        </span>
                                    )}
                                    {version && version.branchName !== 'main' && (
                                        <>
                                            {' · made on experiment '}
                                            <span className="font-mono">{version.branchName}</span>
                                        </>
                                    )}
                                </span>
                            </span>
                            <span className="flex flex-wrap items-center gap-2">
                                {published && !project.customRenderUrl && (
                                    <Button
                                        variant="ghost"
                                        nativeButton={false}
                                        render={
                                            <NewTabLink
                                                to="/quarry/view/$projectId/$commitId"
                                                params={{ projectId, commitId: published }}
                                            />
                                        }
                                    >
                                        <EyeIcon /> Preview
                                    </Button>
                                )}
                                {editor && version?.releaseNumber && (
                                    <Button variant="ghost" onClick={() => setFixing(version)}>
                                        <GitBranchIcon /> Fix this release…
                                    </Button>
                                )}
                                {published && mayPublish && (
                                    <Button
                                        variant="ghost"
                                        onClick={() => setUnpublishing(stage.id)}
                                    >
                                        Withdraw from Gallery…
                                    </Button>
                                )}
                                {mayPublish && (
                                    <Button
                                        variant="outline"
                                        onClick={() => setPublishing(stage.id)}
                                    >
                                        Publish…
                                    </Button>
                                )}
                            </span>
                            {editor && (
                                <PublicationHistory
                                    key={stage.id + ':' + published}
                                    project={projectId}
                                    format={stage.id}
                                    active={published ?? null}
                                    allow={mayPublish && !project.customRenderUrl}
                                    onSelect={(target) => {
                                        setReleaseTarget(target);
                                        setPublishing(stage.id);
                                    }}
                                />
                            )}
                        </li>
                    );
                })}
            </ul>
            {publishing && (
                <PublishDialog
                    branch={branch}
                    projectId={projectId}
                    stageId={publishing}
                    initialRelease={releaseTarget}
                    request={asked?.stageId === publishing ? asked : undefined}
                    onClose={() => {
                        setPublishing(undefined);
                        setReleaseTarget(undefined);
                        setDismissed(true);
                    }}
                />
            )}
            {fixing && (
                <FixRelease
                    projectId={projectId}
                    version={fixing}
                    onClose={() => setFixing(undefined)}
                />
            )}
            {unpublishing && (
                <UnpublishDialog
                    projectId={projectId}
                    stageId={unpublishing}
                    onClose={() => setUnpublishing(undefined)}
                />
            )}
        </section>
    );
}

/**
 * Fix this release (VER-59): a named experiment from the released version, `fix/release-<n>` unless
 * renamed, which says "Release n is not in main" in the list until it is merged.
 */
function FixRelease({
    projectId,
    version,
    onClose
}: {
    projectId: string;
    version: Version;
    onClose: () => void;
}) {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const [name, setName] = useState('fix/release-' + version.releaseNumber);
    const create = useMutation({
        mutationFn: () =>
            $createBranchHead({
                data: { projectId, sourceCommitId: version.id, name: name.trim() }
            }),
        onSuccess: (commitId) => {
            toast.success(
                'Experiment ' +
                    name.trim() +
                    ' started from release ' +
                    version.releaseNumber +
                    '. Main is unchanged.'
            );
            void queryClient.invalidateQueries({ queryKey: ['workspace-branches', projectId] });
            void queryClient.invalidateQueries({ queryKey: ['workspace-divergence', projectId] });
            void navigate({
                to: '/quarry/editor/$projectId/$commitId/$slideId',
                params: {
                    projectId,
                    commitId,
                    slideId: version.firstSlideId ?? 'default'
                },
                search: { mode: 'slides' }
            });
        }
    });
    return (
        <Dialog open onOpenChange={(open) => !open && onClose()}>
            <DialogContent size="sm">
                <DialogHeader>
                    <DialogTitle>Fix release {version.releaseNumber}</DialogTitle>
                </DialogHeader>
                <DialogBody className="flex flex-col gap-3">
                    <form
                        id="fix-release"
                        onSubmit={(event) => {
                            event.preventDefault();
                            create.mutate();
                        }}
                    >
                        <Field
                            id="fix-release-name"
                            label="Experiment name"
                            help={
                                'Starts from ' +
                                releaseName(version) +
                                ', with its slides and code. Main is unchanged. Merge it into main so the next release keeps the fix.'
                            }
                        >
                            <Input
                                id="fix-release-name"
                                aria-describedby={fieldDescription('fix-release-name')}
                                className="font-mono"
                                value={name}
                                onChange={(e) => setName(e.target.value)}
                            />
                        </Field>
                    </form>
                    {create.error && <ErrorNotice title={create.error.message} />}
                </DialogBody>
                <DialogFooter>
                    <Button variant="outline" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button
                        type="submit"
                        form="fix-release"
                        disabled={!name.trim() || create.isPending}
                    >
                        Start the fix
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

/** One branch's history: its slide versions in this format, then its code history. */
function BranchHistory({
    projectId,
    branch,
    divergence,
    onMerged,
    stageId,
    versions,
    loading,
    editor
}: {
    projectId: string;
    branch: SourceBranch;
    divergence?: BranchDivergence;
    onMerged: () => void;
    stageId: string;
    versions: Version[];
    loading: boolean;
    editor: boolean;
}) {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const id = branch.key ? projectId + ':' + branch.key : projectId;
    const actions = experimentActions({
        editor,
        manage: !!branch.mayManage,
        archived: branch.archived,
        main: !branch.key
    });
    const [renaming, setRenaming] = useState(false);
    const [archiving, setArchiving] = useState(false);
    const [merging, setMerging] = useState(false);
    const [all, setAll] = useState(false);
    const [showGit, setShowGit] = useState(false);
    const tree = useQuery({
        queryKey: ['workspace-tree', id],
        queryFn: () => workspace<Tree>(id, 'tree'),
        enabled: editor,
        retry: false
    });
    const code = useQuery({
        queryKey: ['workspace-history', id, tree.data?.version],
        queryFn: () => workspace<string[]>(id, 'history'),
        enabled: editor && showGit && !!tree.data?.commit,
        retry: false
    });
    const changeRef = useMutation({
        mutationFn: (change: { name: string; description?: string } | { hidden: boolean }) =>
            changeBranchRef(id, tree.data, change),
        onSuccess: (_next, change) => {
            void queryClient.invalidateQueries({ queryKey: ['workspace-branches', projectId] });
            void queryClient.invalidateQueries({ queryKey: ['workspace-tree', id] });
            void queryClient.invalidateQueries({ queryKey: ['projects', projectId] });
            toast.success(
                'name' in change
                    ? 'Experiment renamed'
                    : change.hidden
                      ? branch.name + ' is archived'
                      : branch.name + ' is restored'
            );
            setRenaming(false);
            setArchiving(false);
        },
        onError: (e) => toast.error(e.message)
    });
    const edit = useMutation({
        mutationFn: (version: Version) =>
            $createBranchHead({ data: { projectId, sourceCommitId: version.id } }),
        onSuccess: (commitId, version) => {
            toast.success(
                'Started an experiment from ' + versionName(version) + '. Main is unchanged.'
            );
            void queryClient.invalidateQueries({ queryKey: ['workspace-branches', projectId] });
            const slideId = version.firstSlideId ?? 'default';
            void navigate({
                to: '/quarry/editor/$projectId/$commitId/$slideId',
                params: { projectId, commitId, slideId },
                search: { mode: 'slides' }
            });
        },
        onError: (e) => toast.error(e.message)
    });
    const ordered = [...versions].sort(
        (a, b) => Number(b.working) - Number(a.working) || (b.number ?? 0) - (a.number ?? 0)
    );
    const shown = all ? ordered : ordered.slice(0, 8);
    return (
        <section aria-labelledby="branch-history">
            <SectionHead
                id="branch-history"
                title={
                    <>
                        History of <span className="font-mono">{branch.name}</span>
                    </>
                }
                aside={
                    editor && (
                        <span className="flex items-center gap-1">
                            {branch.archived ? (
                                actions.restore && (
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        disabled={changeRef.isPending}
                                        onClick={() => changeRef.mutate({ hidden: false })}
                                    >
                                        <ArrowCounterClockwiseIcon /> Restore
                                    </Button>
                                )
                            ) : branch.needsBase ? null : (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    nativeButton={false}
                                    render={
                                        <Link
                                            {...editLink(projectId, 'slides', {
                                                branch: branch.key,
                                                format: stageId
                                            })}
                                        />
                                    }
                                >
                                    <PencilSimpleIcon /> Open in Edit
                                </Button>
                            )}
                            {!branch.needsBase && actions.merge && aheadOf(divergence) > 0 && (
                                <Button size="sm" onClick={() => setMerging(true)}>
                                    <GitMergeIcon /> Merge into main…
                                </Button>
                            )}
                            {actions.manage && (
                                <DropdownMenu>
                                    <DropdownMenuTrigger
                                        render={
                                            <Button
                                                variant="ghost"
                                                size="icon-sm"
                                                aria-label={'More actions for ' + branch.name}
                                            />
                                        }
                                    >
                                        <DotsThreeIcon />
                                    </DropdownMenuTrigger>
                                    <DropdownMenuContent align="end">
                                        <DropdownMenuItem onClick={() => setRenaming(true)}>
                                            <PencilSimpleIcon /> Rename…
                                        </DropdownMenuItem>
                                        <DropdownMenuItem onClick={() => setArchiving(true)}>
                                            <ArchiveIcon /> Archive…
                                        </DropdownMenuItem>
                                    </DropdownMenuContent>
                                </DropdownMenu>
                            )}
                        </span>
                    )
                }
            />
            {branch.archived && (
                <p className="mb-3 text-text-2">
                    Archived. Its versions and releases are kept.{' '}
                    {actions.restore
                        ? 'Choose Restore to bring it back.'
                        : 'Ask the experiment creator or project owner to restore it.'}
                </p>
            )}
            {branch.archived && branch.archiveTime && (
                <p className="text-sm text-text-2">
                    {branch.archiveReason === 'merged'
                        ? 'Archived after merge'
                        : branch.archiveReason === 'idle'
                          ? 'Archived after 30 days without activity'
                          : 'Archived'}
                    {branch.archivedBy ? ' by ' + branch.archivedBy : ''} ·{' '}
                    <DateDisplay value={branch.archiveTime} fallback="" />
                </p>
            )}
            {branch.reopenedFrom ? (
                <p>Reopened from main at version {branch.reopenedFrom}</p>
            ) : branch.startedFrom ? (
                <p>Started from version {branch.startedFrom}</p>
            ) : null}
            {branch.description && <p>{branch.description}</p>}
            {branch.creator && <p className="text-sm text-text-2">Started by {branch.creator}</p>}
            {branch.needsBase && !branch.archived && editor ? (
                <StartingSlides
                    key={id}
                    id={id}
                    projectId={projectId}
                    current={tree.data?.version}
                />
            ) : loading ? (
                <Skeleton className="h-48" />
            ) : versions.length === 0 ? (
                <EmptyState
                    icon={GitBranchIcon}
                    title="No slide versions yet"
                    body={
                        editor
                            ? 'There’s code here but no saved slides yet. Open it in Slides to start.'
                            : 'Nothing has been saved here yet.'
                    }
                />
            ) : (
                <ol aria-label={'Versions of ' + branch.name} className="flex flex-col">
                    {shown.map((v, index) => (
                        <li
                            key={v.id}
                            className="reveal-host grid grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-x-3 py-2"
                        >
                            <span aria-hidden className="relative flex h-full justify-center">
                                {index < shown.length - 1 && (
                                    <span className="absolute top-4 -bottom-2 w-px bg-line-2" />
                                )}
                                <span
                                    className={cn(
                                        'mt-1.5 size-2.5 border-2',
                                        v.working
                                            ? 'rounded-full border-text-2 bg-bg'
                                            : v.paired?.git
                                              ? 'border-text bg-text'
                                              : 'rounded-full border-text bg-text'
                                    )}
                                />
                            </span>
                            <span className="min-w-0">
                                <span className="block font-medium">
                                    {versionName(v)}
                                    {!v.working && v.message && (
                                        <span className="font-normal text-text-2">
                                            {' '}
                                            · {v.message}
                                        </span>
                                    )}
                                </span>
                                <span className="block text-text-2">
                                    {v.authorName ?? v.authorEmail ?? 'Someone'} ·{' '}
                                    <DateDisplay value={v.updatedAt ?? v.createdAt} fallback="-" />
                                    {v.legacyNumber &&
                                        v.legacyNumber !== v.number &&
                                        ' · Formerly version ' + v.legacyNumber + ' in this format'}
                                    {v.releaseNumber && <> · Release {v.releaseNumber}</>}
                                    {v.paired?.source && (
                                        <span title={v.paired.source}>
                                            {' '}
                                            ·{' '}
                                            {v.paired.kind === 'push'
                                                ? 'Pushed'
                                                : v.paired.git
                                                  ? 'Code'
                                                  : 'Same code'}{' '}
                                            <code>{shortCommit(v.paired.source)}</code>
                                        </span>
                                    )}
                                    {v.paired?.parents?.some(Boolean) && (
                                        <>
                                            {' '}
                                            · {v.paired.kind === 'merge'
                                                ? 'Merged'
                                                : 'Based on'}{' '}
                                            {v.paired.parents
                                                .map((n) => (n ? 'v' + n : 'unknown'))
                                                .join(' + ')}
                                        </>
                                    )}
                                    {v.build?.status === 'pending' && <> · Build pending</>}
                                    {!v.working &&
                                        !v.pinnedBuild &&
                                        (!v.versionId || v.sourceNotRecorded) &&
                                        ' · Source not recorded'}
                                    {!v.working &&
                                        v.code &&
                                        !v.pinnedBuild &&
                                        v.settingsRecorded === false &&
                                        ' · Program settings not recorded'}
                                    {v.working && ' · unsaved changes'}
                                    {v.build?.status === 'failed' && (
                                        <span className="text-err">{' · didn’t build'}</span>
                                    )}
                                </span>
                                {editor && v.number && (
                                    <VersionFigures
                                        project={projectId}
                                        version={v.number}
                                        format={stageId}
                                    />
                                )}
                            </span>
                            <span className="flex items-center gap-1">
                                {!v.working && (
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        nativeButton={false}
                                        render={
                                            <NewTabLink
                                                to="/quarry/view/$projectId/$commitId"
                                                params={{ projectId, commitId: v.id }}
                                            />
                                        }
                                    >
                                        View
                                    </Button>
                                )}
                                {editor && !v.working && (
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        className="reveal"
                                        disabled={edit.isPending}
                                        onClick={() => edit.mutate(v)}
                                    >
                                        Start an experiment from here
                                    </Button>
                                )}
                            </span>
                        </li>
                    ))}
                </ol>
            )}
            {versions.length > shown.length && (
                <Button variant="link" onClick={() => setAll(true)}>
                    View all {versions.length}
                </Button>
            )}
            {versions.length > 0 && (
                <p className="mt-2 flex flex-wrap gap-x-5 text-text-2">
                    <span className="inline-flex items-center gap-1.5">
                        <span aria-hidden className="size-2.5 bg-text" />
                        Git commit
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                        <span aria-hidden className="size-2.5 rounded-full bg-text" />
                        Visual or settings change
                    </span>
                </p>
            )}
            {editor && (
                <div className="mt-8 flex flex-col gap-3">
                    <h3 className="font-semibold">Source</h3>
                    {tree.isError ? (
                        <ErrorNotice
                            title="Couldn’t load the code history. Your code is safe. Try again shortly."
                            body={tree.error.message}
                        />
                    ) : !tree.data ? (
                        <Skeleton className="h-16" />
                    ) : !tree.data.commit ? (
                        <p className="text-text-2">No code versions yet.</p>
                    ) : (
                        <>
                            <p className="text-text-2">
                                Latest code version{' '}
                                <span className="font-mono" title={tree.data.commit}>
                                    {shortCommit(tree.data.commit)}
                                </span>
                                {tree.data.dirty ? ' · there are unsaved code changes' : ''}
                                {tree.data.lastPush && <> · last push by {tree.data.lastPush.by}</>}
                            </p>
                            <button
                                type="button"
                                aria-expanded={showGit}
                                className="text-link w-fit"
                                onClick={() => setShowGit(!showGit)}
                            >
                                {showGit ? 'Hide Git commits' : 'Show individual Git commits'}
                            </button>
                            {showGit && code.data?.length ? (
                                <ol className="flex flex-col divide-y divide-line font-mono text-text-2">
                                    {code.data.slice(0, 10).map((line) => {
                                        const { commit, subject } = codeVersion(line);
                                        return (
                                            <li key={line} className="flex gap-3 py-1.5">
                                                <span className="min-w-0 flex-1 font-sans text-text">
                                                    {subject}
                                                </span>
                                                <span title={commit}>{shortCommit(commit)}</span>
                                            </li>
                                        );
                                    })}
                                </ol>
                            ) : null}
                            <WorkspaceActivity id={id} version={tree.data.version} />
                        </>
                    )}
                </div>
            )}
            {merging && tree.data && divergence && (
                <MergeIntoMain
                    projectId={projectId}
                    branch={branch}
                    branchVersion={tree.data.version}
                    divergence={divergence}
                    onClose={(merged) => {
                        setMerging(false);
                        if (merged) onMerged();
                    }}
                />
            )}
            {renaming && (
                <RenameBranch
                    description={branch.description ?? ''}
                    name={branch.name}
                    pending={changeRef.isPending}
                    onClose={() => setRenaming(false)}
                    onRename={(name, description) => changeRef.mutate({ name, description })}
                />
            )}
            <ConfirmDialog
                open={archiving}
                onOpenChange={setArchiving}
                title={
                    <>
                        Archive <span className="font-mono">{branch.name}</span>?
                    </>
                }
                description="It leaves the experiment list. Its versions and releases are kept, and you can restore it later."
                confirmLabel="Archive"
                pending={changeRef.isPending}
                onConfirm={() => changeRef.mutate({ hidden: true })}
            />
        </section>
    );
}

/**
 * Merge into main (VER-20): says what main gets, saves both sides' unsaved slide edits as versions
 * first, and lists what both sides changed differently when the merge is refused. Main is
 * untouched until a merge succeeds; nothing is published.
 */
function MergeIntoMain({
    projectId,
    branch,
    branchVersion,
    divergence,
    onClose
}: {
    projectId: string;
    branch: SourceBranch;
    branchVersion: number;
    divergence: BranchDivergence;
    onClose: (merged?: boolean) => void;
}) {
    const queryClient = useQueryClient();
    const manage = !!branch.mayManage;
    const main = useQuery({
        queryKey: ['workspace-tree', projectId],
        queryFn: () => workspace<Tree>(projectId, 'tree')
    });
    const [choices, setChoices] = useState<Record<string, ReviewChoice>>({});
    const [conflicts, setConflicts] = useState<ConflictItem[]>([]);
    const [review, setReview] = useState<string>();
    const [revision, setRevision] = useState(0);
    const id = projectId + ':' + branch.key;
    const editors = useQuery({
        queryKey: ['merge-editors', id],
        queryFn: () => workspace<{ main: string[]; experiment: string[] }>(id, 'merge-editors'),
        refetchInterval: 15000,
        retry: false
    });
    const route = 'merge-review?review=' + review;
    const queryKey = ['merge-review', id, route];
    const shared = useQuery({
        queryKey,
        queryFn: () => workspace<ReviewState>(id, route),
        enabled: !!review,
        refetchInterval: (query) => (query.state.data?.state === 'merged' ? false : 3000),
        retry: false
    });
    const latest = shared.data;
    const completed = latest?.state === 'merged';
    const behindReview = !!latest && latest.revision !== revision;
    const share = useMutation({
        mutationFn: () =>
            workspace<ReviewState>(id, route, 'PUT', { revision, choices: Object.values(choices) }),
        onSuccess: (row) => {
            setRevision(row.revision);
            queryClient.setQueryData(queryKey, row);
            toast.success('Choices shared. Nothing has merged yet.');
        },
        onError: (e) => {
            toast.error(e.message);
            void shared.refetch();
        }
    });
    const merge = useMutation({
        onError: (failure) => {
            const result = failure as Error & {
                review?: string;
                conflicts?: ConflictItem[];
                shared?: ReviewState;
            };
            if (result.review && result.conflicts && result.shared && !review) {
                setReview(result.review);
                setConflicts(result.conflicts);
                setRevision(result.shared.revision);
                setChoices(Object.fromEntries(result.shared.choices.map((c) => [c.key, c])));
                queryClient.setQueryData(
                    ['merge-review', id, 'merge-review?review=' + result.review],
                    result.shared
                );
            } else if (review) void shared.refetch();
        },
        mutationFn: () =>
            workspace<{
                name: string;
                versions: { stage: string; number: number | null }[];
            }>(projectId + ':' + branch.key, 'merge', 'POST', {
                main: main.data!.version,
                branch: branchVersion,
                ...(review
                    ? {
                          review,
                          reviewRevision: revision,
                          choices: Object.fromEntries(
                              Object.values(choices).flatMap((c) =>
                                  'side' in c ? [[c.key, c.side]] : []
                              )
                          ),
                          manual: Object.fromEntries(
                              Object.values(choices).flatMap((c) =>
                                  'text' in c ? [[c.key, c.text]] : []
                              )
                          )
                      }
                    : {})
            }),
        onSuccess: (merged) => {
            const number = merged.versions[0]?.number;
            toast.success(mergedMessage(manage), {
                description: number ? 'Main’s new version is version ' + number + '.' : undefined
            });
            void queryClient.invalidateQueries({ queryKey: ['projects', projectId] });
            void queryClient.invalidateQueries({ queryKey: ['workspace-branches', projectId] });
            void queryClient.invalidateQueries({ queryKey: ['workspace-divergence', projectId] });
            void queryClient.invalidateQueries({ queryKey: ['workspace-tree'] });
            onClose(true);
        }
    });
    const behind = (divergence.slides?.behind ?? 0) + (divergence.code?.behind ?? 0);
    const error = merge.error;
    const undecided = conflicts.filter((c) => !choices[c.key]).length;
    return (
        <Dialog open onOpenChange={(open) => !open && onClose()}>
            <DialogContent size={conflicts.length ? 'lg' : 'sm'}>
                <DialogHeader>
                    <DialogTitle>
                        Merge <span className="font-mono">{branch.name}</span> into main
                    </DialogTitle>
                </DialogHeader>
                <DialogBody className="flex flex-col gap-3">
                    <p>
                        Main gets the changes in {aheadDetail(divergence)} from{' '}
                        <span className="font-mono">{branch.name}</span>, as a new version.
                        {behind > 0 && ' Main’s newer changes are kept.'}
                    </p>
                    <p className="text-text-2">
                        Unsaved slide edits on main and on{' '}
                        <span className="font-mono">{branch.name}</span> are saved as versions
                        first. The experiment is then archived; Show archived brings it back.
                        Nothing is published until you publish.
                    </p>
                    {error && !completed && <ErrorNotice title={error.message} />}
                    {completed && latest && (
                        <output>
                            {latest.by} merged this experiment. Your local choices remain here for
                            comparison.
                        </output>
                    )}
                    {shared.isError && <p role="alert">{shared.error.message}</p>}
                    {latest && !completed && (
                        <div className="flex flex-wrap items-center gap-2 text-sm">
                            <span>
                                {latest.revision
                                    ? 'Choices shared by ' + latest.by
                                    : 'Only you see your choices until you share or merge.'}
                            </span>
                            {behindReview ? (
                                <>
                                    <p>
                                        Someone changed the shared choices. Compare them below
                                        before continuing.
                                    </p>
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        onClick={() => setRevision(latest.revision)}
                                    >
                                        Keep my choices after comparison
                                    </Button>
                                </>
                            ) : (
                                <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={
                                        share.isPending ||
                                        merge.isPending ||
                                        !Object.keys(choices).length
                                    }
                                    onClick={() => share.mutate()}
                                >
                                    Share choices
                                </Button>
                            )}
                        </div>
                    )}
                    {conflicts.length > 0 && (
                        <section aria-label="Conflicts" className="flex flex-col gap-2">
                            <p>
                                {conflicts.length === 1
                                    ? 'Main and ' + branch.name + ' changed one thing differently.'
                                    : 'Main and ' +
                                      branch.name +
                                      ' changed ' +
                                      conflicts.length +
                                      ' things differently.'}{' '}
                                Choose which to keep for each, then merge. Everything else merges as
                                before.
                            </p>
                            <ul className="flex flex-col gap-3">
                                {conflicts.map((item) => (
                                    <li key={item.key}>
                                        <MergeConflictCard
                                            item={item}
                                            branch={branch.name}
                                            choice={choices[item.key]}
                                            shared={latest?.choices.find((c) => c.key === item.key)}
                                            choose={(choice) =>
                                                setChoices((old) => ({
                                                    ...old,
                                                    [item.key]: choice
                                                }))
                                            }
                                        />
                                    </li>
                                ))}
                            </ul>
                        </section>
                    )}
                </DialogBody>
                <DialogFooter>
                    <Button variant="outline" onClick={() => onClose()}>
                        Cancel
                    </Button>
                    <Button
                        disabled={
                            !main.data ||
                            editors.isPending ||
                            merge.isPending ||
                            share.isPending ||
                            completed ||
                            behindReview ||
                            undecided > 0
                        }
                        onClick={() => merge.mutate()}
                    >
                        {merge.isPending
                            ? 'Merging…'
                            : conflicts.length
                              ? 'Merge with these choices'
                              : 'Merge into main'}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

function RenameBranch({
    description,
    name,
    pending,
    onClose,
    onRename
}: {
    name: string;
    pending: boolean;
    onClose: () => void;
    description: string;
    onRename: (name: string, description: string) => void;
}) {
    const [value, setValue] = useState(name);
    const [note, setNote] = useState(description);
    return (
        <Dialog open onOpenChange={(open) => !open && onClose()}>
            <DialogContent size="sm">
                <DialogHeader>
                    <DialogTitle>
                        Rename <span className="font-mono">{name}</span>
                    </DialogTitle>
                </DialogHeader>
                <DialogBody>
                    <form
                        id="rename-branch"
                        onSubmit={(event) => {
                            event.preventDefault();
                            onRename(value.trim(), note.trim());
                        }}
                    >
                        <Field
                            id="branch-new-name"
                            label="New name"
                            help="History and releases are kept. Remember to update the upstream branch in local clones."
                        >
                            <Input
                                id="branch-new-name"
                                aria-describedby={fieldDescription('branch-new-name')}
                                className="font-mono"
                                value={value}
                                onChange={(e) => setValue(e.target.value)}
                            />
                        </Field>
                        <Field id="branch-description" label="Description (optional)">
                            <Input
                                id="branch-description"
                                maxLength={280}
                                value={note}
                                onChange={(e) => setNote(e.target.value)}
                            />
                        </Field>
                    </form>
                </DialogBody>
                <DialogFooter>
                    <Button variant="outline" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button
                        type="submit"
                        form="rename-branch"
                        disabled={
                            pending ||
                            !value.trim() ||
                            (value.trim() === name && note.trim() === description)
                        }
                    >
                        Rename
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

/** New branch: a paired branch from main's latest code version, made in Vizzy and in Git. */
function NewBranch({ projectId, onClose }: { projectId: string; onClose: (key?: string) => void }) {
    const { data: user } = useSuspenseQuery(authQueryOptions());
    const branches = useBranches(projectId);
    const [typed, setName] = useState<string | null>(null);
    const [missing, setMissing] = useState(false);
    const nameField = useRef<HTMLInputElement>(null);
    const suggested = branches.data
        ? suggestExperimentName(
              user,
              branches.data.map((branch) => branch.name)
          )
        : '';
    const name = typed ?? suggested;
    const tree = useQuery({
        queryKey: ['workspace-tree', projectId],
        queryFn: () => workspace<Tree>(projectId, 'tree')
    });
    const create = useCreateBranch(projectId, onClose);
    const blocked = !tree.data || tree.data.dirty;
    return (
        <Dialog open onOpenChange={(open) => !open && onClose()}>
            <DialogContent size="sm" initialFocus={nameField}>
                <DialogHeader>
                    <DialogTitle>New experiment</DialogTitle>
                </DialogHeader>
                <DialogBody>
                    <form
                        id="new-branch"
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (!name.trim()) return setMissing(true);
                            if (!blocked && !create.isPending) create.mutate(name.trim());
                        }}
                    >
                        <Field
                            id="branch-name"
                            label="Name"
                            error={
                                missing && !name.trim() ? 'Give the experiment a name.' : undefined
                            }
                            help={
                                !tree.data
                                    ? 'Checking main has a saved version…'
                                    : tree.data.dirty
                                      ? 'Save a version of main first. Your code changes are kept, but an experiment can only start from a saved version.'
                                      : 'Starts as a copy of main’s latest version. Unsaved slide edits on main are saved as a version first, so it starts with them.'
                            }
                        >
                            <Input
                                id="branch-name"
                                aria-describedby={fieldDescription('branch-name')}
                                className="font-mono"
                                aria-invalid={missing && !name.trim()}
                                ref={nameField}
                                value={name}
                                onChange={(e) => setName(e.target.value)}
                            />
                        </Field>
                    </form>
                </DialogBody>
                <DialogFooter>
                    <Button variant="outline" onClick={() => onClose()}>
                        Cancel
                    </Button>
                    <Button type="submit" form="new-branch" disabled={blocked || create.isPending}>
                        Create experiment
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

/** S13: clone address and command, Git sign-in with an access token, local preview with linked media. */
function LocalDevelopment({ projectId }: { projectId: string }) {
    const { data: project } = useSuspenseQuery(projectQueryOptions(projectId));
    const { data: user } = useSuspenseQuery(authQueryOptions());
    const { branch } = Route.useSearch();
    const id = branch ? projectId + ':' + branch : projectId;
    const queryClient = useQueryClient();
    const editor = canEditIn(project, user);
    const branches = useBranches(projectId);
    const refusal = useQuery({
        queryKey: ['my-git-refusal', projectId, user?.email],
        queryFn: () =>
            workspace<{ createdAt: number; branch: string; advice: string } | null>(
                projectId,
                'my-git-refusal'
            ),
        enabled: editor,
        refetchInterval: 60000
    });
    const tree = useQuery({
        queryKey: ['workspace-tree', id],
        queryFn: () => workspace<Tree>(id, 'tree'),
        enabled: editor
    });
    const [busy, setBusy] = useState(false);
    if (!editor)
        return (
            <EmptyState
                icon={LockSimpleIcon}
                title="Only editors can work on this project from a computer"
                body="Ask an owner of this project to make you an editor."
            />
        );
    if (tree.isError)
        return (
            <ErrorNotice
                title="Couldn’t reach the code history. Your work is safe. Try again shortly."
                body={tree.error.message}
                onRetry={() => void tree.refetch()}
            />
        );
    if (!tree.data || !branches.data) return <Skeleton className="h-64" />;
    const base = tree.data;
    const action = async (f: () => Promise<void>) => {
        setBusy(true);
        try {
            await f();
        } catch (e) {
            toast.error((e as Error).message);
        } finally {
            setBusy(false);
            void queryClient.invalidateQueries({ queryKey: ['workspace-tree', id] });
            void queryClient.invalidateQueries({ queryKey: ['workspace-branches', projectId] });
        }
    };
    return (
        <>
            {refusal.data && (
                <aside className="rounded-lg border p-4" aria-live="polite" aria-atomic="true">
                    <h3 className="font-medium wrap-anywhere">
                        Your last rejected push
                        {refusal.data.branch ? ' to ' + refusal.data.branch : ''} ·{' '}
                        {new Date(refusal.data.createdAt).toLocaleString()}
                    </h3>
                    <p>{refusal.data.advice}</p>
                </aside>
            )}
            <WorkspaceGit
                refs={branches.data}
                projectId={projectId}
                tree={base}
                blocked={busy}
                initialize={() =>
                    void action(async () => {
                        await workspace<Tree>(id, 'initialize', 'POST', { version: base.version });
                        toast.success('Created the first version on main');
                    })
                }
            />
        </>
    );
}

function StartingSlides({
    id,
    projectId,
    current
}: {
    id: string;
    projectId: string;
    current?: number;
}) {
    const cache = useQueryClient();
    const [chosen, setChosen] = useState('');
    const list = useQuery({
        queryKey: ['starting-slides', id, current],
        queryFn: () =>
            workspace<{ number: number; message: string; match: boolean }[]>(id, 'branch-base'),
        enabled: current !== undefined
    });
    const first = useMutation({
        mutationFn: () =>
            workspace<{ number: number }>(projectId, 'versions', 'POST', {
                message: 'Starting slides for an imported experiment'
            }),
        onSuccess: (saved) => {
            setChosen(String(saved.number));
            void list.refetch();
            void cache.invalidateQueries({ queryKey: ['projects', projectId] });
        },
        onError: (e) => {
            toast.error(e.message);
            void list.refetch();
        }
    });
    const start = useMutation({
        mutationFn: () =>
            workspace<Tree>(id, 'branch-base', 'PUT', { version: current, number: Number(chosen) }),
        onSuccess: () => {
            toast.success('Starting slides saved. Your pushed code is unchanged.');
            for (const key of [
                ['workspace-tree', id],
                ['workspace-branches', projectId],
                ['projects', projectId],
                ['workspace-divergence', projectId]
            ])
                void cache.invalidateQueries({ queryKey: key });
        },
        onError: (e) => toast.error(e.message)
    });
    return (
        <div className="my-3 flex flex-col gap-3 rounded-lg border p-4">
            <h3 className="font-medium">Which slides go with this code?</h3>
            <p>
                Your Git push added code. Choose a saved version for this experiment’s slides and
                settings. Everyone on this experiment will share that choice. Main stays unchanged.
            </p>
            {list.isError && <p role="alert">{list.error.message}</p>}
            {list.data?.length === 0 && (
                <>
                    <p>
                        Main has no saved version yet. Saving one includes everyone’s current edits
                        to the slides, code and settings on main. This does not publish them.
                    </p>
                    <Button
                        variant="outline"
                        disabled={first.isPending}
                        onClick={() => first.mutate()}
                    >
                        Save the first version of main
                    </Button>
                </>
            )}
            <div className="flex flex-wrap gap-2">
                {list.data?.slice(0, 6).map((v) => (
                    <Button
                        key={v.number}
                        variant="outline"
                        size="sm"
                        aria-pressed={chosen === String(v.number)}
                        onClick={() => setChosen(String(v.number))}
                    >
                        {v.match ? 'Matching code · ' : ''}Version {v.number} ·{' '}
                        {v.message.slice(0, 55)}
                    </Button>
                ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
                <label>
                    Version number{' '}
                    <input
                        type="number"
                        min={1}
                        className="w-28 rounded border bg-transparent p-2"
                        value={chosen}
                        onChange={(e) => setChosen(e.currentTarget.value)}
                    />
                </label>
                <Button
                    disabled={
                        !/^[1-9]\d*$/.test(chosen) || current === undefined || start.isPending
                    }
                    onClick={() => start.mutate()}
                >
                    Use these slides and settings
                </Button>
            </div>
        </div>
    );
}

type PublicationRow = {
    sequence: number;
    kind: 'publish' | 'unpublish' | 'rollback' | 'restore' | 'baseline';
    releaseId: string | null;
    releaseNumber: number | null;
    previousReleaseId: string | null;
    by: string | null;
    at: number | null;
};
function PublicationHistory({
    project,
    format,
    active,
    allow,
    onSelect
}: {
    project: string;
    format: string;
    active: string | null;
    allow: boolean;
    onSelect: (commit: string) => void;
}) {
    const [open, setOpen] = useState(false);
    const [pages, setPages] = useState<number[]>([]);
    const before = pages.at(-1);
    const history = useQuery({
        queryKey: ['publications', project, format, active, before],
        queryFn: () =>
            workspace<PublicationRow[]>(
                project,
                'publications?format=' +
                    encodeURIComponent(format) +
                    (before ? '&before=' + before : '')
            ),
        enabled: open
    });
    const rows = history.data ?? [];
    const current = !before && rows[0]?.releaseId === active ? rows[0] : undefined;
    const previous =
        current && current.kind !== 'rollback' && current.kind !== 'unpublish'
            ? current.previousReleaseId
            : null;
    const labels = {
        publish: 'Published',
        unpublish: 'Withdrawn from Gallery',
        rollback: 'Rolled back to',
        restore: 'Restored',
        baseline: 'In the Gallery at upgrade'
    };
    const seen = new Set<string>();
    return (
        <details
            onToggle={(event) => setOpen(event.currentTarget.open)}
            className="w-full min-w-0 py-1 text-sm"
        >
            <summary className="cursor-pointer text-text-2">Release history</summary>
            {history.isFetching && <p>Loading publication history…</p>}
            {history.isError && <p role="alert">{history.error.message}</p>}
            {history.isSuccess && !rows.length && (
                <p>No recorded changes to this format’s Gallery release.</p>
            )}
            <ol className="mt-2 divide-y divide-line">
                {rows.map((row) => {
                    const id = row.releaseId;
                    const available =
                        id && allow && row.releaseNumber && id !== active && !seen.has(id);
                    if (id) seen.add(id);
                    return (
                        <li key={row.sequence} className="flex flex-wrap items-center gap-2 py-2">
                            <span className="flex-1">
                                {labels[row.kind]}
                                {row.releaseNumber ? ' · Release ' + row.releaseNumber : ''}
                                {row.by && <span className="text-text-2"> · {row.by}</span>}
                                {row.at && (
                                    <span className="text-text-2">
                                        {' '}
                                        · <DateDisplay value={row.at} fallback="" />
                                    </span>
                                )}
                            </span>
                            {available && id ? (
                                <Button size="sm" variant="outline" onClick={() => onSelect(id)}>
                                    {id === previous ? 'Review rollback to' : 'Review restore of'}{' '}
                                    Release {row.releaseNumber}…
                                </Button>
                            ) : null}
                        </li>
                    );
                })}
            </ol>
            {pages.length > 0 && (
                <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setPages((old) => old.slice(0, -1))}
                >
                    Newer changes
                </Button>
            )}
            {rows.length > 0 && rows.at(-1)!.sequence > 1 && (
                <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setPages((old) => [...old, rows.at(-1)!.sequence])}
                >
                    Older changes
                </Button>
            )}
        </details>
    );
}
