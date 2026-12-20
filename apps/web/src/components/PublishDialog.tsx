import { CircleNotchIcon, GlobeXIcon } from '@phosphor-icons/react';
import { authQueryOptions } from '@repo/auth/tanstack/queries';
import type { ProjectStage } from '@repo/db/documents';
import { Button } from '@repo/ui/components/button';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { DateDisplay } from '@repo/ui/components/date-display';
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle
} from '@repo/ui/components/dialog';
import { EmptyState, ErrorNotice } from '@repo/ui/components/feedback';
import { cn } from '@repo/ui/lib/utils';
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';

import { canPublishProject } from '~/lib/authz';
import { formatLabel } from '~/lib/projectRole';
import { consequences, loadPublicationImpact, publishChecks } from '~/lib/publicationImpact';
import { publishStep, requiresPrograms } from '~/lib/releaseChecks';
import { useActingAs } from '~/lib/signOut';
import {
    buildRefusal,
    publishChoices,
    releaseName,
    versionName,
    versionsOf,
    type Version
} from '~/lib/versions';
import { workspace } from '~/lib/workspaceClient';
import {
    $publishCommit,
    $publishCustomRenderProject,
    $requestPublish
} from '~/server/projects.fns';
import { commitsQueryOptions, projectQueryOptions } from '~/server/projects.queries';

import { showPublished } from './publishedToast';
import { RelaunchNow } from './RelaunchNow';
import { ChangeList, CheckList, ComposedPreview, ReleaseReview } from './ReleaseReview';

/** Whether the signed-in person may publish now (publisher, not acting as someone else). */
export function useMayPublish() {
    const { data: user } = useSuspenseQuery(authQueryOptions());
    const acting = useActingAs().actingFor !== null;
    return canPublishProject(user) && !acting;
}

/**
 * Publish… from the Studio bar: choose the version the Gallery shows for one format (decisions 2,
 * 23, 41). Any saved version on any branch may be published; a working copy never is (decision
 * 91), so current edits are saved as a version first. Versions with programs, or whose branch has
 * pushed code, open the release review, which pins their code.
 */
export function PublishDialog({
    projectId,
    stageId,
    request,
    onClose
}: {
    projectId: string;
    stageId: string;
    /** An *Ask to publish* request this was opened from: its version is chosen (row 8). */
    request?: { from: string; versionId: string | null; version: string | null };
    onClose: () => void;
}) {
    const { data: project } = useSuspenseQuery(projectQueryOptions(projectId));
    const stage = project.stages.find((s) => s.id === stageId);
    const { data: commits } = useQuery({
        ...commitsQueryOptions(projectId, stageId),
        enabled: !project.customRenderUrl
    });
    const mayPublish = useMayPublish();
    const acting = useActingAs().actingFor !== null;
    const ask = useMutation({
        mutationFn: (versionId: string | null) =>
            $requestPublish({ data: { projectId, stageId, versionId } }),
        onSuccess: ({ asked }) => {
            toast.success(
                'Asked ' +
                    asked +
                    (asked === 1 ? ' person' : ' people') +
                    ' who may publish. They get an email.'
            );
            onClose();
        },
        onError: (e) => toast.error(e.message)
    });
    const [chosen, setChosen] = useState<string | undefined>(request?.versionId ?? undefined);
    const [showAll, setShowAll] = useState(false);
    // The Preview step, in this same dialog (rows 7 and 8).
    const [previewing, setPreviewing] = useState<Version>();
    const [busy, setBusy] = useState(false);
    const [unpublishing, setUnpublishing] = useState(false);
    const publish = usePublish(projectId, stageId);
    const versions = commits && stage ? versionsOf(commits, stage) : [];
    const published = versions.find((v) => v.id === stage?.publishedCommitId);
    const mainCode = useQuery({
        queryKey: ['workspace-tree', projectId],
        queryFn: () => workspace<{ commit?: string | null }>(projectId, 'tree'),
        enabled: !project.customRenderUrl,
        retry: false
    });
    const candidates = stage ? publishChoices(versions, stage, !!mainCode.data?.commit) : [];
    const shown = showAll ? candidates : candidates.slice(0, 6);
    // A version that didn't build is listed but never chosen for you (VER-12).
    const selected =
        candidates.find((v) => v.id === chosen) ??
        candidates.find((v) => !buildRefusal(v)) ??
        candidates[0];
    const custom = !!project.customRenderUrl;
    const refusal = selected && !custom ? buildRefusal(selected) : null;
    // A version whose branch has pushed code is reviewed so the release pins that code: an
    // application project's screens and controller run from it even when no slide names a program.
    const branch = selected?.workspaceBranch
        ? projectId + ':' + selected.workspaceBranch
        : projectId;
    const code = useQuery({
        queryKey: ['workspace-tree', branch],
        queryFn: () => workspace<{ commit?: string | null }>(branch, 'tree'),
        enabled: !!selected && !selected.pinnedBuild && !requiresPrograms(selected.content),
        retry: false
    });
    if (!stage) return null;
    const step = selected
        ? publishStep(selected, { status: code.status, commit: code.data?.commit })
        : undefined;
    const reviewed = step === 'review';

    const current = stage.publishedCommitId
        ? custom || !published
            ? 'the published version'
            : releaseName(published)
        : null;
    const previewName = (v: Version) => (v.working ? 'the current slides' : versionName(v));

    return (
        <>
            <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
                <DialogContent
                    size="md"
                    className={previewing ? 'max-h-[94vh] sm:max-w-6xl' : undefined}
                >
                    <DialogHeader>
                        <DialogTitle>
                            Publish {stage.name}{' '}
                            <span className="font-mono text-text-2">
                                {formatLabel(stage.layout)}
                            </span>
                            {previewing && (
                                <span className="font-normal text-text-2">
                                    {' · Preview of ' + previewName(previewing)}
                                </span>
                            )}
                        </DialogTitle>
                    </DialogHeader>
                    {previewing && reviewed ? (
                        <ReleaseReview
                            project={projectId}
                            stage={stage}
                            branch={previewing.workspaceBranch}
                            commit={previewing.id}
                            versionName={previewName(previewing)}
                            current={current}
                            onBack={() => setPreviewing(undefined)}
                            onBusy={setBusy}
                            onClose={onClose}
                        />
                    ) : previewing ? (
                        <SlidesPreview
                            projectId={projectId}
                            stage={stage}
                            version={previewing}
                            current={current}
                            primary={stage.id === project.defaultStageId}
                            publish={publish}
                            onBack={() => setPreviewing(undefined)}
                            onClose={onClose}
                        />
                    ) : (
                        <>
                            <DialogBody>
                                <DialogDescription>
                                    {custom
                                        ? 'The Gallery opens this project’s own page on the display.'
                                        : 'Choose which version visitors get in the Gallery. Displays showing it now keep the current one until it ends.'}
                                </DialogDescription>
                                <p className="flex items-center justify-between gap-3 rounded-ctl border border-line px-3 py-2">
                                    <span>
                                        {stage.publishedCommitId
                                            ? 'In the Gallery: ' +
                                              (custom || !published
                                                  ? 'published'
                                                  : releaseName(published))
                                            : 'Not in the Gallery yet'}
                                    </span>
                                    {stage.publishedCommitId && mayPublish && (
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            onClick={() => setUnpublishing(true)}
                                        >
                                            <GlobeXIcon /> Withdraw from Gallery…
                                        </Button>
                                    )}
                                </p>
                                {!custom && (
                                    <RelaunchNow
                                        projectId={projectId}
                                        stageId={stage.id}
                                        mayPublish={mayPublish}
                                    />
                                )}
                                {request && (
                                    <output className="block">
                                        {request.from} asked you to publish{' '}
                                        {request.version ?? 'this format'}.
                                    </output>
                                )}
                                {!mayPublish && (
                                    <p className="text-text-2">
                                        {acting
                                            ? 'Stop acting as someone else to publish.'
                                            : 'You can’t publish this yourself. Choose a version and ask someone who can.'}
                                    </p>
                                )}
                                {!custom &&
                                    (commits === undefined ? (
                                        <p className="text-text-2">Loading saved versions…</p>
                                    ) : candidates.length === 0 ? (
                                        <EmptyState
                                            title="Nothing new to publish"
                                            body="Only saved versions are published. Save one in the editor first (⌘S)."
                                            bare
                                        />
                                    ) : (
                                        <fieldset className="flex flex-col gap-1" disabled={acting}>
                                            <legend className="mb-1 font-medium">Version</legend>
                                            {shown.map((v) => (
                                                <div
                                                    key={v.id}
                                                    className={cn(
                                                        'flex items-start gap-3 rounded-ctl px-3 py-2 hover:bg-hover',
                                                        selected?.id === v.id && 'bg-press'
                                                    )}
                                                >
                                                    <input
                                                        id={'publish-version-' + v.id}
                                                        type="radio"
                                                        name="publish-version"
                                                        className="mt-1 accent-(--accent)"
                                                        checked={selected?.id === v.id}
                                                        onChange={() => setChosen(v.id)}
                                                    />
                                                    <label
                                                        htmlFor={'publish-version-' + v.id}
                                                        className="min-w-0 flex-1 cursor-pointer font-medium"
                                                    >
                                                        {v.working
                                                            ? 'Current slides with the latest code'
                                                            : versionName(v)}
                                                        {buildRefusal(v) && (
                                                            <span className="font-normal text-err">
                                                                {' · didn’t build'}
                                                            </span>
                                                        )}
                                                        {v.number && v.branchName !== 'main' && (
                                                            <span className="font-normal text-text-2">
                                                                {' · made on experiment '}
                                                                <span className="font-mono">
                                                                    {v.branchName}
                                                                </span>
                                                            </span>
                                                        )}
                                                        <span className="block truncate font-normal text-text-2">
                                                            {v.working
                                                                ? 'Saved as a new version when you publish'
                                                                : v.message}
                                                            {' · '}
                                                            <DateDisplay
                                                                value={v.updatedAt ?? v.createdAt}
                                                                fallback="-"
                                                            />
                                                        </span>
                                                    </label>
                                                </div>
                                            ))}
                                            {candidates.length > shown.length && (
                                                <Button
                                                    variant="link"
                                                    className="self-start"
                                                    onClick={() => setShowAll(true)}
                                                >
                                                    View all {candidates.length}
                                                </Button>
                                            )}
                                        </fieldset>
                                    ))}
                                {refusal && (
                                    <ErrorNotice title={refusal.title} body={refusal.body} />
                                )}
                                {!custom && step === 'unchecked' && (
                                    <ErrorNotice
                                        title="Couldn’t check this version’s code. Nothing was published. Try again."
                                        onRetry={() => void code.refetch()}
                                        retrying={code.isFetching}
                                    />
                                )}
                            </DialogBody>
                            <DialogFooter>
                                <Button variant="outline" onClick={onClose}>
                                    Cancel
                                </Button>
                                {!mayPublish && !acting ? (
                                    <Button
                                        disabled={
                                            ask.isPending || (!custom && !selected) || !!refusal
                                        }
                                        onClick={() =>
                                            ask.mutate(custom || !selected ? null : selected.id)
                                        }
                                    >
                                        {ask.isPending ? (
                                            <CircleNotchIcon className="animate-spin" />
                                        ) : null}
                                        Ask to publish
                                    </Button>
                                ) : (
                                    <Button
                                        disabled={
                                            !mayPublish ||
                                            publish.isPending ||
                                            !!refusal ||
                                            (custom
                                                ? !!stage.publishedCommitId
                                                : step !== 'review' && step !== 'publish')
                                        }
                                        onClick={() => {
                                            if (custom)
                                                return publish.mutate(
                                                    {
                                                        custom: true,
                                                        primary: stage.id === project.defaultStageId
                                                    },
                                                    { onSuccess: onClose }
                                                );
                                            if (
                                                !selected ||
                                                (step !== 'review' && step !== 'publish')
                                            )
                                                return;
                                            setPreviewing(selected);
                                        }}
                                    >
                                        {publish.isPending ? (
                                            <CircleNotchIcon className="animate-spin" />
                                        ) : null}
                                        {custom ? 'Publish' : 'Preview…'}
                                    </Button>
                                )}
                            </DialogFooter>
                        </>
                    )}
                </DialogContent>
            </Dialog>
            {publish.confirm}
            {unpublishing && (
                <UnpublishDialog
                    projectId={projectId}
                    stageId={stageId}
                    onClose={(done) => {
                        setUnpublishing(false);
                        if (done) onClose();
                    }}
                />
            )}
        </>
    );
}

type ImpactAsk = { lines: string[]; resolve: (ok: boolean) => void };

/** Publishes a version or a custom-render project, asking first when services or walls change. */
function usePublish(projectId: string, stageId: string) {
    const queryClient = useQueryClient();
    const [ask, setAsk] = useState<ImpactAsk>();
    const mutation = useMutation({
        mutationFn: async (
            input:
                | { custom: true; primary: boolean }
                | {
                      commitId: string;
                      primary: boolean;
                      expected: string | null;
                      /** What the Preview step showed would change; asked again only if it differs. */
                      shown?: string[] | null;
                  }
        ) => {
            // A custom-render project is published only when nothing is, so it expects none.
            const lines = await loadPublicationImpact(
                projectId,
                stageId,
                'publish',
                'custom' in input ? null : input.expected,
                input.primary
            );
            const seen =
                'shown' in input && JSON.stringify(input.shown ?? null) === JSON.stringify(lines);
            if (
                lines &&
                !seen &&
                !(await new Promise<boolean>((resolve) => setAsk({ lines, resolve })))
            )
                throw Object.assign(Error('cancelled'), { cancelled: true });
            if ('custom' in input)
                return $publishCustomRenderProject({ data: { projectId, stageId } });
            return $publishCommit({
                data: {
                    projectId,
                    stageId,
                    commitId: input.commitId,
                    expectedPublished: input.expected,
                    expectedPrimary: input.primary
                }
            });
        },
        onSuccess: (_done, input) => {
            const stage = queryClient
                .getQueryData(projectQueryOptions(projectId).queryKey)
                ?.stages.find((s) => s.id === stageId);
            showPublished(queryClient, {
                projectId,
                stageId,
                now: 'custom' in input ? (stage?.publishedCommitId ?? null) : input.commitId,
                before: 'custom' in input ? null : input.expected
            });
        },
        onError: (e) => {
            if (!(e as { cancelled?: boolean }).cancelled) toast.error(e.message);
        }
    });
    const confirm = ask ? (
        <ConfirmDialog
            open
            onOpenChange={(open) => {
                if (!open) {
                    ask.resolve(false);
                    setAsk(undefined);
                }
            }}
            title="Publish this version?"
            description="What changes when it reaches the Gallery:"
            confirmLabel="Publish"
            onConfirm={() => {
                ask.resolve(true);
                setAsk(undefined);
            }}
        >
            <ImpactList lines={ask.lines} />
        </ConfirmDialog>
    ) : null;
    return Object.assign(mutation, { confirm });
}

export function ImpactList({ lines }: { lines: string[] }) {
    return (
        <ul className="flex list-disc flex-col gap-1 pl-5 text-text-2">
            {lines.map((line) => (
                <li key={line}>{line}</li>
            ))}
        </ul>
    );
}

/**
 * Unpublish a format (VER-64): the confirmation names what leaves the Gallery and what changes for
 * services, scheduled tasks, walls and checkpoints (STU-P-104).
 */
export function UnpublishDialog({
    projectId,
    stageId,
    onClose
}: {
    projectId: string;
    stageId: string;
    onClose: (done: boolean) => void;
}) {
    const { data: project } = useSuspenseQuery(projectQueryOptions(projectId));
    const queryClient = useQueryClient();
    const stage = project.stages.find((s) => s.id === stageId);
    const primary = stageId === project.defaultStageId;
    const expected = stage?.publishedCommitId ?? null;
    const impact = useQuery({
        queryKey: ['publication-impact', projectId, stageId, 'unpublish', expected, primary],
        queryFn: () => loadPublicationImpact(projectId, stageId, 'unpublish', expected, primary),
        retry: false
    });
    const mutation = useMutation({
        mutationFn: () =>
            $publishCommit({
                data: {
                    projectId,
                    stageId,
                    commitId: null,
                    expectedPublished: expected,
                    expectedPrimary: primary
                }
            }),
        onSuccess: () => {
            toast.success(`${stage?.name ?? 'The presentation'} withdrawn from the Gallery`);
            void queryClient.invalidateQueries({ queryKey: ['projects'] });
            onClose(true);
        },
        onError: (e) => toast.error(e.message)
    });
    if (!stage) return null;
    return (
        <ConfirmDialog
            open
            onOpenChange={(open) => !open && onClose(false)}
            title={`Withdraw ${stage.name} ${formatLabel(stage.layout)} from the Gallery?`}
            description="It leaves the Gallery. Displays showing it finish, then return to their resting screen. The version is kept and you can publish it again."
            confirmLabel="Withdraw"
            pendingLabel="Withdrawing…"
            pending={mutation.isPending || impact.isPending}
            danger
            onConfirm={() => mutation.mutate()}
        >
            {impact.error ? (
                <p role="alert" className="text-err">
                    {impact.error.message}
                </p>
            ) : impact.data ? (
                <ImpactList lines={impact.data} />
            ) : null}
        </ConfirmDialog>
    );
}

/**
 * The Preview step of Publish for a slides-only version (rows 7 and 8): the whole display and
 * each screen, the checks, and what changes for whom, then Publish, in the same dialog.
 */
function SlidesPreview({
    projectId,
    stage,
    version,
    current,
    primary,
    publish,
    onBack,
    onClose
}: {
    projectId: string;
    stage: ProjectStage;
    version: Version;
    current: string | null;
    primary: boolean;
    publish: ReturnType<typeof usePublish>;
    onBack: () => void;
    onClose: () => void;
}) {
    const expected = stage.publishedCommitId ?? null;
    const impact = useQuery({
        queryKey: ['publication-impact', projectId, stage.id, 'publish', expected, primary],
        queryFn: () => loadPublicationImpact(projectId, stage.id, 'publish', expected, primary),
        retry: false
    });
    const name = versionName(version);
    return (
        <>
            <DialogBody className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
                <div className="flex min-w-0 flex-col gap-3">
                    <p className="text-text-2">Preview · only you see it.</p>
                    <ComposedPreview
                        select={() => {}}
                        plan={{
                            content: version.content,
                            commit: version.id,
                            artifact: '',
                            programs: []
                        }}
                        project={projectId}
                        stage={stage}
                    />
                </div>
                <div className="flex min-w-0 flex-col gap-3 text-sm">
                    <CheckList
                        checks={publishChecks({
                            slides: version.content.slides.length,
                            programs: null
                        })}
                    />
                    {impact.isPending ? (
                        <p className="text-text-2">Checking what changes…</p>
                    ) : impact.isError ? (
                        <ErrorNotice
                            title={impact.error.message}
                            onRetry={() => void impact.refetch()}
                            retrying={impact.isFetching}
                        />
                    ) : (
                        <ChangeList
                            lines={consequences({ version: name, current, impact: impact.data })}
                        />
                    )}
                </div>
            </DialogBody>
            <DialogFooter>
                <Button variant="outline" disabled={publish.isPending} onClick={onBack}>
                    Back
                </Button>
                <Button
                    disabled={publish.isPending || !impact.isSuccess}
                    onClick={() =>
                        publish.mutate(
                            {
                                commitId: version.id,
                                primary,
                                expected,
                                shown: impact.data
                            },
                            { onSuccess: onClose }
                        )
                    }
                >
                    {publish.isPending ? <CircleNotchIcon className="animate-spin" /> : null}
                    Publish
                </Button>
            </DialogFooter>
        </>
    );
}
