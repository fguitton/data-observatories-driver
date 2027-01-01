import {
    ArrowLeftIcon,
    CheckIcon,
    PencilSimpleIcon,
    PlayIcon,
    TrashIcon,
    UserPlusIcon,
    WarningCircleIcon
} from '@phosphor-icons/react';
import { authQueryOptions } from '@repo/auth/tanstack/queries';
import { Button } from '@repo/ui/components/button';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@repo/ui/components/dialog';
import { Input } from '@repo/ui/components/input';
import { Label } from '@repo/ui/components/label';
import { PageHead } from '@repo/ui/components/page-head';
import { Status } from '@repo/ui/components/status';
import { Switch } from '@repo/ui/components/switch';
import { Textarea } from '@repo/ui/components/textarea';
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { toast } from 'sonner';

import { field } from '~/components/library/ProjectLibrary';
import { NewTabLink } from '~/components/NewTabLink';
import { SchedulePlanner } from '~/components/signage/SchedulePlanner';
import { SignageEntryList } from '~/components/SignageEntryList';
import { canEditSlideshow, canManageSlideshow, managesAllSignage } from '~/lib/signageAccess';
import { describeEntry, sameSchedule } from '~/lib/signageSchedule';
import { wallLayoutTemplatesQueryOptions } from '~/server/projects.queries';
import {
    $approveSignageLoop,
    $declineSignageLoop,
    $deleteSignageSlideshow,
    $saveSignageSchedule,
    $updateSignageSlideshow
} from '~/server/signage.fns';
import {
    signageEntryStatusQueryOptions,
    signageRuntimeStatusQueryOptions,
    signageSchedulingQueryOptions,
    signageSlideshowQueryOptions,
    signageSlideshowsQueryOptions
} from '~/server/signage.queries';

export const Route = createFileRoute('/admin/signage/$slideshowId')({
    loader: ({ context, params }) =>
        Promise.all([
            context.queryClient.query({
                ...signageSlideshowQueryOptions(params.slideshowId),
                staleTime: 'static'
            }),
            context.queryClient.query({
                ...signageEntryStatusQueryOptions(params.slideshowId),
                staleTime: 'static'
            }),
            context.queryClient.query({
                ...signageSchedulingQueryOptions(params.slideshowId),
                staleTime: 'static'
            }),
            context.queryClient.query({ ...wallLayoutTemplatesQueryOptions(), staleTime: 'static' })
        ]),
    component: SignageDetail,
    head: () => ({ meta: [{ title: 'Signage loop · Operations · Vizzy Studio' }] })
});

/** How long a loop shows each slide and the pause between them, as published. */
function timingSummary(content: {
    defaultDisplayDurationMs: number;
    defaultGapDurationMs: number;
    gapMode: 'hold' | 'blank';
}) {
    const time = `${Number((content.defaultDisplayDurationMs / 1_000).toFixed(1))} s on each slide unless it sets its own`;
    const pause = Number((content.defaultGapDurationMs / 1_000).toFixed(1));
    if (!pause) return `${time}. No pause between slides.`;
    return `${time}. A ${pause} s pause between slides, ${content.gapMode === 'blank' ? 'showing black' : 'keeping the last slide'}.`;
}

function SignageDetail() {
    const { slideshowId } = Route.useParams();
    const { data: slideshow } = useSuspenseQuery(signageSlideshowQueryOptions(slideshowId));
    return (
        <SignageEditor
            key={`${slideshow.id}:${slideshow.updatedAt}:${slideshow.liveRevision}`}
            initial={slideshow}
        />
    );
}

function SignageEditor({
    initial
}: {
    initial: Awaited<ReturnType<typeof import('~/server/signage.fns').$getSignageSlideshow>>;
}) {
    const labelId = useId();
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const { data: user } = useSuspenseQuery(authQueryOptions());
    const { data: persistedStatus } = useSuspenseQuery(signageEntryStatusQueryOptions(initial.id));
    const [draft, setDraft] = useState(initial);
    const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
    const globalManager = managesAllSignage(user);
    const canEdit = canEditSlideshow(user, initial);
    const canManage = canManageSlideshow(user, initial);
    const canDelete = canManage && !initial.enabled;
    const runtimeQuery = useQuery(signageRuntimeStatusQueryOptions(initial.id));
    const { data: scheduling } = useSuspenseQuery(signageSchedulingQueryOptions(initial.id));
    const wallName = (wallId: string) =>
        scheduling.walls.find((wall) => wall.wallId === wallId)?.name ?? wallId;
    const statusByEntryId = new Map(
        persistedStatus.live.map((status) => [status.entry.id, status])
    );

    const saveMutation = useMutation({
        mutationFn: () =>
            $updateSignageSlideshow({
                data: {
                    id: draft.id,
                    name: draft.name,
                    enabled: draft.enabled,
                    collaborators: draft.collaborators.filter(
                        ({ email }) => email.trim().length > 0
                    ),
                    expectedUpdatedAt: initial.updatedAt,
                    expectedLiveRevision: initial.liveRevision
                }
            }),
        onSuccess: async () => {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['signage', 'slideshows'] }),
                queryClient.invalidateQueries({
                    queryKey: ['signage', 'slideshows', initial.id]
                })
            ]);
            toast.success('Loop saved');
        },
        onError: (error: Error) => toast.error(error.message)
    });

    // An operator's schedule plays at once (GAL-64, decision 4).
    const scheduleMutation = useMutation({
        mutationFn: (schedule: typeof initial.schedule) =>
            $saveSignageSchedule({
                data: { id: initial.id, schedule, expectedLiveRevision: initial.liveRevision }
            }),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ['signage', 'slideshows'] });
            toast.success('Schedule saved. The displays follow it now.');
        },
        onError: (error: Error) => toast.error(error.message)
    });

    const deleteMutation = useMutation({
        mutationFn: () => $deleteSignageSlideshow({ data: { id: initial.id } }),
        onSuccess: async () => {
            await navigate({ to: '/admin/signage' });
            // Leave first, then drop the deleted loop's queries: refetching them would fail.
            queryClient.removeQueries({
                queryKey: signageSlideshowQueryOptions(initial.id).queryKey
            });
            await queryClient.invalidateQueries({
                queryKey: signageSlideshowsQueryOptions().queryKey,
                exact: true
            });
        },
        onError: (error: Error) => toast.error(error.message)
    });

    const review = initial.review;
    // Asked before what plays last changed: approving it would undo that change (GAL-65).
    const outOfDate = review !== null && review.liveRevision !== initial.liveRevision;
    const approveMutation = useMutation({
        mutationFn: (reviewId: string) =>
            $approveSignageLoop({
                data: { id: initial.id, reviewId, expectedLiveRevision: initial.liveRevision }
            }),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ['signage', 'slideshows'] });
            toast.success('Approved. The displays play it from each slide’s next turn.');
        },
        onError: (error: Error) => toast.error(error.message)
    });

    const [declining, setDeclining] = useState(false);
    const [reason, setReason] = useState('');
    const declineMutation = useMutation({
        mutationFn: (reviewId: string) =>
            $declineSignageLoop({
                data: { id: initial.id, reviewId, reason: reason.trim() || undefined }
            }),
        onSuccess: async () => {
            setDeclining(false);
            setReason('');
            await queryClient.invalidateQueries({ queryKey: ['signage', 'slideshows'] });
            toast.success('Declined. The displays keep playing the published loop.');
        },
        onError: (error: Error) => toast.error(error.message)
    });

    const runtime = runtimeQuery.data;
    const runtimeEntry = runtime?.currentEntryId
        ? statusByEntryId.get(runtime.currentEntryId)
        : undefined;
    const secondsToTransition = runtime?.nextTransitionAt
        ? Math.max(0, Math.ceil((runtime.nextTransitionAt - runtimeQuery.dataUpdatedAt) / 1_000))
        : null;

    return (
        <>
            <Button
                variant="ghost"
                className="self-start"
                render={<Link to="/admin/signage" />}
                nativeButton={false}
            >
                <ArrowLeftIcon /> Signage
            </Button>
            <PageHead
                title={draft.name || 'Untitled loop'}
                description={
                    <>
                        Choose where and when the loop plays. Owned by {initial.createdBy}, who
                        builds it in Studio. Its slides and timing change in Studio, by Publish
                        loop.
                        {canEdit ? null : ' You can see this loop but not change it.'}
                    </>
                }
                actions={
                    <>
                        <Button
                            variant="outline"
                            render={
                                <NewTabLink
                                    to="/quarry/signage/$slideshowId"
                                    params={{ slideshowId: initial.id }}
                                />
                            }
                            nativeButton={false}
                        >
                            <PencilSimpleIcon /> Edit in Studio
                        </Button>
                        <Button
                            variant="destructive"
                            disabled={!canDelete || deleteMutation.isPending}
                            title={
                                canManage && initial.enabled
                                    ? 'Turn off “Play this loop on its schedule” before deleting it.'
                                    : undefined
                            }
                            onClick={() => setDeleteConfirmOpen(true)}
                        >
                            <TrashIcon /> Delete
                        </Button>
                        <Button
                            disabled={!canEdit || saveMutation.isPending || !draft.name.trim()}
                            onClick={() => saveMutation.mutate()}
                        >
                            {saveMutation.isPending ? 'Saving…' : 'Save'}
                        </Button>
                    </>
                }
            />

            <section className="flex flex-col gap-4 rounded-box border border-line p-5">
                <h2 className="text-body font-semibold">Settings</h2>
                <div className="grid gap-3 md:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                        <Label htmlFor="slideshow-name">Name</Label>
                        <Input
                            id="slideshow-name"
                            value={draft.name}
                            disabled={!canEdit}
                            onChange={(event) =>
                                setDraft((current) => ({
                                    ...current,
                                    name: event.target.value
                                }))
                            }
                        />
                    </div>
                    <div className="flex flex-col gap-1.5">
                        <span className="text-ui font-medium">Display size</span>
                        <span className="text-ui text-text-2">
                            {initial.layout.columns} × {initial.layout.rows} screens,{' '}
                            {initial.layout.screenWidth} × {initial.layout.screenHeight}. Change it
                            in the loop’s editor, then publish the loop.
                        </span>
                    </div>
                </div>
            </section>

            <section
                aria-labelledby="h-playback"
                className="flex flex-col gap-3 rounded-box border border-line p-5"
            >
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 id="h-playback" className="text-body font-semibold">
                        Playback status
                    </h2>
                    <Status
                        tone={runtime?.state === 'waiting' ? 'warn' : 'neutral'}
                        icon={
                            runtime?.state === 'waiting'
                                ? WarningCircleIcon
                                : runtime?.state === 'running'
                                  ? PlayIcon
                                  : undefined
                        }
                    >
                        {runtimeQuery.isLoading
                            ? 'Checking playback…'
                            : runtime?.state === 'running'
                              ? runtime.phase === 'gap'
                                  ? 'Between slides'
                                  : 'Playing'
                              : runtime?.state === 'waiting'
                                ? 'Waiting for a slide it can play'
                                : runtime?.state === 'starting'
                                  ? 'Starting'
                                  : runtime?.state === 'unscheduled'
                                    ? 'Not its time on any display'
                                    : 'Disabled'}
                    </Status>
                </div>

                {runtime?.state === 'running' && (
                    <div className="rounded-ctl bg-hover p-3">
                        <div className="font-medium">
                            {runtimeEntry?.slideName ?? runtime.currentEntryId}
                        </div>
                        <div className="mt-1 text-ui text-text-2">
                            {runtimeEntry?.projectName}
                            {runtimeEntry?.stageName ? ` · ${runtimeEntry.stageName}` : ''}
                            {secondsToTransition !== null
                                ? ` · Next slide in ${secondsToTransition} s`
                                : ''}
                        </div>
                    </div>
                )}

                {runtimeQuery.isLoading ? (
                    <p className="text-ui text-text-2">Loading displays…</p>
                ) : runtime?.walls.length ? (
                    <div className="grid gap-2 md:grid-cols-2">
                        {runtime.walls.map((wall) => (
                            <div
                                key={wall.wallId}
                                className="flex items-center justify-between gap-3 rounded-ctl border border-line px-3 py-2"
                            >
                                <span>{wallName(wall.wallId)}</span>
                                <Status
                                    tone={wall.lastBindError ? 'err' : 'neutral'}
                                    icon={wall.lastBindError ? WarningCircleIcon : undefined}
                                >
                                    {wall.lastBindError
                                        ? `Could not show the loop: ${wall.lastBindError}`
                                        : !wall.scheduled
                                          ? 'Not its time'
                                          : wall.suppressed
                                            ? 'Waiting for a presentation to end'
                                            : 'Playing the loop'}
                                </Status>
                            </div>
                        ))}
                    </div>
                ) : (
                    <p className="text-ui text-text-2">Not scheduled on any display yet.</p>
                )}
            </section>

            {review ? (
                <section
                    aria-labelledby="h-review"
                    className="flex flex-col gap-3 rounded-box border border-warn p-5"
                >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                            <h2 id="h-review" className="text-body font-semibold">
                                Waiting for you
                            </h2>
                            <p className="text-ui text-text-2">
                                {review.requestedBy} published these slides on{' '}
                                {new Date(review.requestedAt).toLocaleString('en-GB', {
                                    dateStyle: 'medium',
                                    timeStyle: 'short'
                                })}
                                . The displays play the playlist below until you approve.
                            </p>
                            {outOfDate ? (
                                <p className="text-ui text-warn">
                                    Changed since this was asked. Ask again.
                                </p>
                            ) : null}
                        </div>
                        <div className="flex gap-2">
                            <Button
                                variant="outline"
                                disabled={!globalManager || declineMutation.isPending}
                                onClick={() => setDeclining(true)}
                            >
                                Decline…
                            </Button>
                            <Button
                                disabled={!globalManager || outOfDate || approveMutation.isPending}
                                onClick={() => approveMutation.mutate(review.id)}
                            >
                                <CheckIcon /> {approveMutation.isPending ? 'Approving…' : 'Approve'}
                            </Button>
                        </div>
                    </div>
                    <p className="text-ui text-text-2">{timingSummary(review.content)}</p>
                    {sameSchedule(review.content.schedule, initial.schedule) ? null : (
                        <div className="flex flex-col gap-1.5">
                            <h3 className="font-medium">Requested times</h3>
                            {review.content.schedule.length ? (
                                <ul aria-label="Requested times" className="list-disc pl-5">
                                    {review.content.schedule.map((entry) => (
                                        <li key={entry.id}>
                                            {entry.wallIds.map(wallName).join(', ')}:{' '}
                                            {describeEntry(entry)}
                                        </li>
                                    ))}
                                </ul>
                            ) : (
                                <p className="text-ui text-text-2">
                                    No times: the loop would play nowhere.
                                </p>
                            )}
                        </div>
                    )}
                    <SignageEntryList
                        label="Published by the owner"
                        entries={review.content.entries}
                        statuses={persistedStatus.review}
                        defaultDisplayDurationMs={review.content.defaultDisplayDurationMs}
                        defaultGapDurationMs={review.content.defaultGapDurationMs}
                    />
                    <Dialog open={declining} onOpenChange={setDeclining}>
                        <DialogContent className="w-96 p-5">
                            <DialogTitle>Decline this loop</DialogTitle>
                            <DialogDescription className="mt-1">
                                The displays keep playing the published loop. The owner keeps their
                                draft and sees your answer.
                            </DialogDescription>
                            <div className="mt-4 flex flex-col gap-1.5">
                                <Label htmlFor="decline-reason">Reason (optional)</Label>
                                <Textarea
                                    id="decline-reason"
                                    value={reason}
                                    maxLength={500}
                                    onChange={(event) => setReason(event.target.value)}
                                />
                            </div>
                            <div className="mt-4 flex justify-end gap-2">
                                <Button variant="outline" onClick={() => setDeclining(false)}>
                                    Cancel
                                </Button>
                                <Button
                                    variant="destructive"
                                    disabled={declineMutation.isPending}
                                    onClick={() => declineMutation.mutate(review.id)}
                                >
                                    {declineMutation.isPending ? 'Declining…' : 'Decline'}
                                </Button>
                            </div>
                        </DialogContent>
                    </Dialog>
                </section>
            ) : null}

            <section className="flex flex-col gap-3 rounded-box border border-line p-5">
                <div>
                    <h2 className="text-body font-semibold">Playlist</h2>
                    <p className="text-ui text-text-2">
                        What the displays play. The owner changes it in Studio and publishes it for
                        Operations to approve.
                    </p>
                </div>
                <p className="text-ui text-text-2">{timingSummary(initial)}</p>
                {initial.entries.length === 0 ? (
                    <p className="text-ui text-text-2">
                        No slides yet. The owner adds them in Studio.
                    </p>
                ) : (
                    <SignageEntryList
                        label="Playlist"
                        entries={initial.entries}
                        statuses={persistedStatus.live}
                        defaultDisplayDurationMs={initial.defaultDisplayDurationMs}
                        defaultGapDurationMs={initial.defaultGapDurationMs}
                    />
                )}
            </section>

            <section className="flex flex-col gap-3 rounded-box border border-line p-5">
                <div className="flex items-center justify-between gap-3">
                    <div>
                        <h2 className="text-body font-semibold">Sharing</h2>
                        <p className="text-ui text-text-2">
                            {!canManage &&
                                'Only the loop’s creator and staff change who has access.'}
                        </p>
                    </div>
                    <Button
                        size="sm"
                        variant="outline"
                        disabled={!canManage}
                        onClick={() =>
                            setDraft((current) => ({
                                ...current,
                                collaborators: [
                                    ...current.collaborators,
                                    { email: '', role: 'viewer' }
                                ]
                            }))
                        }
                    >
                        <UserPlusIcon /> Add collaborator
                    </Button>
                </div>
                {draft.collaborators.length === 0 ? (
                    <p className="text-ui text-text-2">No collaborators yet.</p>
                ) : (
                    <div className="flex flex-col gap-2">
                        {draft.collaborators.map((collaborator, index) => (
                            <div
                                key={`collaborator-${index}`}
                                className="grid gap-2 sm:grid-cols-[1fr_140px_auto]"
                            >
                                <Input
                                    type="email"
                                    aria-label={`Collaborator ${index + 1} email`}
                                    placeholder="person@example.com"
                                    value={collaborator.email}
                                    disabled={!canManage}
                                    onChange={(event) =>
                                        setDraft((current) => ({
                                            ...current,
                                            collaborators: current.collaborators.map(
                                                (candidate, candidateIndex) =>
                                                    candidateIndex === index
                                                        ? {
                                                              ...candidate,
                                                              email: event.target.value
                                                          }
                                                        : candidate
                                            )
                                        }))
                                    }
                                />
                                <select
                                    aria-label={`Collaborator ${index + 1} role`}
                                    className={field + ' disabled:opacity-45'}
                                    value={collaborator.role}
                                    disabled={!canManage}
                                    onChange={(event) =>
                                        setDraft((current) => ({
                                            ...current,
                                            collaborators: current.collaborators.map(
                                                (candidate, candidateIndex) =>
                                                    candidateIndex === index
                                                        ? {
                                                              ...candidate,
                                                              role:
                                                                  event.target.value === 'editor'
                                                                      ? 'editor'
                                                                      : 'viewer'
                                                          }
                                                        : candidate
                                            )
                                        }))
                                    }
                                >
                                    <option value="viewer">Viewer</option>
                                    <option value="editor">Editor</option>
                                </select>
                                <Button
                                    size="icon-sm"
                                    variant="ghost"
                                    aria-label={`Remove collaborator ${index + 1}`}
                                    disabled={!canManage}
                                    onClick={() =>
                                        setDraft((current) => ({
                                            ...current,
                                            collaborators: current.collaborators.filter(
                                                (_, candidateIndex) => candidateIndex !== index
                                            )
                                        }))
                                    }
                                >
                                    <TrashIcon />
                                </Button>
                            </div>
                        ))}
                    </div>
                )}
            </section>

            {globalManager && (
                <section
                    aria-labelledby="h-schedule"
                    className="flex flex-col gap-3 rounded-box border border-line p-5"
                >
                    <div>
                        <h2 id="h-schedule" className="text-body font-semibold">
                            Schedule
                        </h2>
                        <p className="text-ui text-text-2">
                            Where and when the loop plays, every week. Your changes play at once.
                            Between scheduled times a display shows nothing.
                        </p>
                    </div>
                    <SchedulePlanner
                        loop={initial}
                        displays={scheduling.walls}
                        others={scheduling.loops}
                        canEdit
                        pending={scheduleMutation.isPending}
                        onChange={(schedule) => scheduleMutation.mutate(schedule)}
                    />
                    <label
                        htmlFor={labelId + '-enabled'}
                        className="flex items-center gap-3 font-medium"
                    >
                        <Switch
                            id={labelId + '-enabled'}
                            checked={draft.enabled}
                            onCheckedChange={(enabled) =>
                                setDraft((current) => ({ ...current, enabled }))
                            }
                        />
                        Play this loop on its schedule
                    </label>
                </section>
            )}

            <ConfirmDialog
                open={deleteConfirmOpen}
                onOpenChange={setDeleteConfirmOpen}
                danger
                title={`Delete “${initial.name}”?`}
                description="The loop and its playlist are deleted. This cannot be undone."
                confirmLabel="Delete loop"
                pendingLabel="Deleting…"
                pending={deleteMutation.isPending}
                onConfirm={() => deleteMutation.mutate()}
            />
        </>
    );
}
