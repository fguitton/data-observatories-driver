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
import { stageLayoutsEqual } from '@repo/db/schema';
import { Badge } from '@repo/ui/components/badge';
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
import { useState } from 'react';
import { toast } from 'sonner';

import { field } from '~/components/library/ProjectLibrary';
import { NewTabLink } from '~/components/NewTabLink';
import { SignageEntryList } from '~/components/SignageEntryList';
import { WallPresetPicker } from '~/components/WallPresetPicker';
import { canEditSlideshow, canManageSlideshow, managesAllSignage } from '~/lib/signageAccess';
import { adminWallsQueryOptions } from '~/server/admin.queries';
import { wallLayoutTemplatesQueryOptions } from '~/server/projects.queries';
import {
    $approveSignageLoop,
    $declineSignageLoop,
    $deleteSignageSlideshow,
    $updateSignageSlideshow
} from '~/server/signage.fns';
import {
    signageEntryStatusQueryOptions,
    signageRuntimeStatusQueryOptions,
    signageSlideshowQueryOptions,
    signageSlideshowsQueryOptions
} from '~/server/signage.queries';

export const Route = createFileRoute('/admin/signage/$slideshowId')({
    loader: ({ context, params }) =>
        Promise.all([
            context.queryClient.ensureQueryData(signageSlideshowQueryOptions(params.slideshowId)),
            context.queryClient.ensureQueryData(signageEntryStatusQueryOptions(params.slideshowId)),
            context.queryClient.ensureQueryData(wallLayoutTemplatesQueryOptions())
        ]),
    component: SignageDetail,
    head: () => ({ meta: [{ title: 'Signage loop · Operations · Vizzy Studio' }] })
});

/** The pause a loop makes between slides, as the owner set it. */
function pauseSummary(content: { defaultGapDurationMs: number; gapMode: 'hold' | 'blank' }) {
    const seconds = Number((content.defaultGapDurationMs / 1_000).toFixed(1));
    if (!seconds) return 'No pause between slides.';
    return `A ${seconds} s pause between slides, ${content.gapMode === 'blank' ? 'showing black' : 'keeping the last slide'}.`;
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
    const wallsQuery = useQuery({
        ...adminWallsQueryOptions(),
        enabled: globalManager
    });
    const statusByEntryId = new Map(persistedStatus.map((status) => [status.entry.id, status]));

    const saveMutation = useMutation({
        mutationFn: () =>
            $updateSignageSlideshow({
                data: {
                    id: draft.id,
                    name: draft.name,
                    layout: draft.layout,
                    defaultDisplayDurationMs: draft.defaultDisplayDurationMs,
                    targetWallIds: draft.targetWallIds,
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

    const setDisplaySeconds = (value: string) => {
        const seconds = Number.parseFloat(value);
        setDraft((current) => ({
            ...current,
            defaultDisplayDurationMs: Math.max(
                100,
                Math.round((Number.isFinite(seconds) ? seconds : 0) * 1_000)
            )
        }));
    };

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
                        Choose how long each slide shows and which displays the loop plays on. Owned
                        by {initial.createdBy}, who builds it in Studio.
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
                                    ? 'Turn off “Play this loop on its displays” before deleting it.'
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
                    <WallPresetPicker
                        idPrefix="slideshow-layout"
                        value={draft.layout}
                        disabled={!canEdit}
                        onChange={(layout) => {
                            if (!layout) return;
                            setDraft((current) => ({ ...current, layout }));
                        }}
                    />
                </div>
                <div className="grid gap-3 md:grid-cols-3">
                    <div className="flex flex-col gap-1.5">
                        <Label htmlFor="display-duration">Time on each slide (seconds)</Label>
                        <Input
                            id="display-duration"
                            type="number"
                            min={0.1}
                            step={0.1}
                            disabled={!canEdit}
                            value={draft.defaultDisplayDurationMs / 1_000}
                            onChange={(event) => setDisplaySeconds(event.target.value)}
                        />
                    </div>
                </div>
            </section>

            <section className="flex flex-col gap-3 rounded-box border border-line p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-body font-semibold">Playback status</h2>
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
                                <span className="font-mono text-ui">{wall.wallId}</span>
                                <Status
                                    tone={wall.lastBindError ? 'err' : 'neutral'}
                                    icon={wall.lastBindError ? WarningCircleIcon : undefined}
                                >
                                    {wall.lastBindError
                                        ? `Could not show the loop: ${wall.lastBindError}`
                                        : wall.suppressed
                                          ? 'Someone is presenting'
                                          : 'Playing the loop'}
                                </Status>
                            </div>
                        ))}
                    </div>
                ) : (
                    <p className="text-ui text-text-2">Not set to play on any display yet.</p>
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
                                disabled={!globalManager || approveMutation.isPending}
                                onClick={() => approveMutation.mutate(review.id)}
                            >
                                <CheckIcon /> {approveMutation.isPending ? 'Approving…' : 'Approve'}
                            </Button>
                        </div>
                    </div>
                    <p className="text-ui text-text-2">{pauseSummary(review.content)}</p>
                    <SignageEntryList
                        label="Published by the owner"
                        entries={review.content.entries}
                        statuses={persistedStatus}
                        defaultDisplayDurationMs={initial.defaultDisplayDurationMs}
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
                <p className="text-ui text-text-2">{pauseSummary(initial)}</p>
                {initial.entries.length === 0 ? (
                    <p className="text-ui text-text-2">
                        No slides yet. The owner adds them in Studio.
                    </p>
                ) : (
                    <SignageEntryList
                        label="Playlist"
                        entries={initial.entries}
                        statuses={persistedStatus}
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
                <section className="flex flex-col gap-3 rounded-box border border-line p-5">
                    <div>
                        <h2 className="text-body font-semibold">Displays</h2>
                        <p className="text-ui text-text-2">
                            A display plays one enabled loop at a time.
                        </p>
                    </div>
                    {wallsQuery.data?.map((wall) => {
                        const template = wall.layoutTemplate;
                        const layoutMatches = template && stageLayoutsEqual(template, draft.layout);
                        return (
                            <label
                                key={wall.wallId}
                                className="flex min-h-10 flex-wrap items-center gap-3 rounded-ctl border border-line px-3 py-2"
                            >
                                <input
                                    type="checkbox"
                                    className="accent-accent"
                                    checked={draft.targetWallIds.includes(wall.wallId)}
                                    onChange={(event) =>
                                        setDraft((current) => ({
                                            ...current,
                                            targetWallIds: event.target.checked
                                                ? [...current.targetWallIds, wall.wallId]
                                                : current.targetWallIds.filter(
                                                      (wallId) => wallId !== wall.wallId
                                                  )
                                        }))
                                    }
                                />
                                <span>{wall.name || wall.wallId}</span>
                                <span className="font-mono text-ui text-text-2">{wall.wallId}</span>
                                <Badge
                                    variant={
                                        !template
                                            ? 'outline'
                                            : layoutMatches
                                              ? 'secondary'
                                              : 'destructive'
                                    }
                                >
                                    {!template
                                        ? 'Display size not set'
                                        : layoutMatches
                                          ? 'Same size'
                                          : `Different size · ${template.columns} × ${template.rows} · ${template.screenWidth} × ${template.screenHeight}`}
                                </Badge>
                            </label>
                        );
                    })}
                    <label className="flex items-center gap-3 font-medium">
                        <Switch
                            checked={draft.enabled}
                            onCheckedChange={(enabled) =>
                                setDraft((current) => ({ ...current, enabled }))
                            }
                        />
                        Play this loop on its displays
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
