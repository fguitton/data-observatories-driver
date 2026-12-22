import { ArrowClockwiseIcon, CpuIcon, WarningCircleIcon } from '@phosphor-icons/react';
import { hasPermission } from '@repo/db/permissions';
import { Button } from '@repo/ui/components/button';
import { PageHead } from '@repo/ui/components/page-head';
import { Status } from '@repo/ui/components/status';
import { useQuery, useMutation } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { Fragment, useState } from 'react';

import { Notice, EmptyList, ConfirmTask } from '~/components/library/AdminFeedback';
import { useAdminState } from '~/components/library/AdminMemory';
import { Metric, Pages, RequestStatus, dateTime } from '~/components/operations/parts';
import { ProcessingSkeleton } from '~/components/operations/ProcessingSkeleton';
import { FilterSelect, ResourceTable } from '~/components/ResourceTable';
import { libraryId } from '~/lib/projectLibrary';
import {
    $storageReport,
    $verifyStorage,
    $reencodeVideo,
    $processing,
    $retryJob,
    $refreshIndex
} from '~/server/operations.fns';

export const Route = createFileRoute('/admin/processing')({
    validateSearch: (q: Record<string, unknown>): { job?: string } => ({
        job: libraryId.safeParse(q.job).data
    }),
    component: Processing,
    head: () => ({ meta: [{ title: 'Processing · Operations · Vizzy Studio' }] })
});
const names = {
    process_image_asset: 'Images',
    process_video_asset: 'Video',
    process_image_tiles: 'Deep Zoom',
    recognize_image_text: 'Image text'
};
const subtitle = 'text-ui text-text-2';
type Job = Awaited<ReturnType<typeof $processing>>['jobs'][number];
function StorageHealth({ manage, account }: { manage: boolean; account?: string }) {
    const report = useQuery({
        queryKey: ['storage-health', account],
        queryFn: () => $storageReport(),
        refetchInterval: (query) => (query.state.data?.scan?.status === 'running' ? 5000 : 30000)
    });
    const verify = useMutation({
        mutationFn: (thorough: boolean) => $verifyStorage({ data: { thorough } }),
        onSuccess: () => void report.refetch()
    });
    const info = report.data;
    if (!info && !report.isError) return null;
    const scan = info?.scan;
    const running = scan?.status === 'running';
    return (
        <section className="flex flex-col gap-2 rounded-box border border-line p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-body font-semibold">Shared media storage</h2>
                {manage && (
                    <div className="flex flex-wrap gap-2">
                        <Button
                            variant="outline"
                            disabled={running || verify.isPending || !info?.verified}
                            onClick={() => verify.mutate(false)}
                        >
                            Check library files
                        </Button>
                        <Button
                            variant="outline"
                            disabled={running || verify.isPending || !info?.verified}
                            onClick={() => verify.mutate(true)}
                        >
                            Verify indexed content
                        </Button>
                    </div>
                )}
            </div>
            <div aria-live="polite">
                {report.isError || !info?.verified ? (
                    <p className="text-err">
                        Cannot verify this library. Check the bucket, connection and access
                        settings.
                    </p>
                ) : (
                    <p>
                        Connected to the correct library.{' '}
                        {running
                            ? 'Checking files…'
                            : !scan
                              ? 'Files have not been checked yet.'
                              : scan.status === 'interrupted'
                                ? 'Check interrupted. Run it again.'
                                : 'Last check finished ' + dateTime(scan.at) + '.'}
                    </p>
                )}
                {scan && (
                    <p className={scan.issues ? 'text-err' : 'text-text-3'}>
                        {scan.checked.toLocaleString()} files checked ·{' '}
                        {scan.issues.toLocaleString()} missing or inconsistent
                        {scan.thorough && ' · Includes content verification'}
                    </p>
                )}
                {verify.isError && (
                    <p className="text-err">Could not start the check. Refresh and try again.</p>
                )}
            </div>
            {scan?.examples.length ? (
                <details>
                    <summary>Files to review</summary>
                    <ul className="break-all">
                        {scan.examples.map((name, i) => (
                            <li key={i}>{name}</li>
                        ))}
                    </ul>
                </details>
            ) : null}
            <p className="text-text-3">
                Checks media, previews and image tiles in the background. This can take time on
                large libraries. Verifying indexed content also reads every indexed original, poster
                and variant to compare it with the version used by presentations. Files stay
                unchanged.
            </p>
        </section>
    );
}
function Processing() {
    const { job } = Route.useSearch();
    return <JobList key={job ?? 'all'} />;
}
function JobList() {
    const { user } = Route.useRouteContext();
    const { job } = Route.useSearch();
    const admin = hasPermission(user, 'processing.manage');
    const [state, setState] = useAdminState<Job['status'] | undefined>(
        'jobs:status:' + job,
        undefined
    );
    const [type, setType] = useAdminState<Job['type'] | undefined>('jobs:type:' + job, undefined);
    const [page, change] = useAdminState('jobs:page:' + job, 0);
    const [confirm, setConfirm] = useState<string>();
    const report = useQuery({
        queryKey: ['processing', user?.email, admin, job, state, type, page],
        queryFn: () => $processing({ data: { job, state, type, page } }),
        refetchInterval: 5000
    });
    const data = report.data;
    const c = data?.coverage;
    const encode = useMutation({
        mutationFn: (id: string) => $reencodeVideo({ data: id }),
        onSuccess: () => {
            void report.refetch();
        }
    });
    const action = useMutation({
        mutationFn: (id: string) => (id === 'refresh' ? $refreshIndex() : $retryJob({ data: id })),
        onSuccess: () => {
            void report.refetch();
        }
    });
    const head = (
        <PageHead
            title="Processing"
            description={
                <span>
                    Vizzy prepares uploaded images and videos for displays and reads the text in
                    images. This page shows that work and the workers doing it.{' '}
                    <span className="text-text-3">Updates every 5 s.</span>
                </span>
            }
            actions={
                admin && (
                    <Button
                        variant="outline"
                        disabled={action.isPending || c?.requested}
                        onClick={() => setConfirm('refresh')}
                    >
                        <ArrowClockwiseIcon />
                        {c?.requested ? 'Already queued' : 'Scan images'}
                    </Button>
                )
            }
        />
    );
    if (!data || !c)
        return (
            <>
                {head}
                {report.isPending ? (
                    <ProcessingSkeleton />
                ) : (
                    <RequestStatus
                        loading={false}
                        error={report.error}
                        retry={() => void report.refetch()}
                    />
                )}
            </>
        );
    const waiting = data.jobs.some((j) => j.status === 'queued' && !j.available);
    return (
        <>
            {head}
            {confirm && (
                <ConfirmTask
                    job={confirm}
                    close={() => setConfirm(undefined)}
                    submit={() => {
                        setConfirm(undefined);
                        if (confirm.startsWith('encode:')) encode.mutate(confirm.slice(7));
                        else action.mutate(confirm);
                    }}
                />
            )}
            {waiting ? (
                <Notice state="degraded" affects="jobs are waiting">
                    Some jobs are waiting because no worker can take them. Check the worker pool and
                    shared storage.
                </Notice>
            ) : !data.workers.some((w) => w.live) ? (
                <Notice state="degraded" affects="no workers">
                    No worker has checked in recently.
                </Notice>
            ) : null}
            {c.error ? (
                <Notice state="degraded" affects="image text search">
                    The library check failed. It will try again by itself.
                </Notice>
            ) : c.checked && report.dataUpdatedAt - c.checked > 1200000 ? (
                <Notice state="delayed">
                    Search coverage is from the last check that finished.
                </Notice>
            ) : null}
            <RequestStatus
                loading={false}
                error={report.error}
                retry={() => void report.refetch()}
            />
            {encode.isError && (
                <Notice state="error">
                    Couldn’t start the new video copy. Check the job list before trying again.
                </Notice>
            )}
            {encode.isSuccess && (
                <output className={subtitle}>
                    {encode.data === 'exists'
                        ? 'A job already exists for this encoding profile.'
                        : encode.data
                          ? 'New video copy queued. Presentations keep the video they use now.'
                          : 'The original video is missing. Upload it again in the project’s media.'}
                </output>
            )}
            {action.isError && (
                <Notice state="error" retry={() => void report.refetch()}>
                    Couldn’t do that. Refresh the list to see the job’s current state, then try
                    again.
                </Notice>
            )}
            {action.isSuccess && (
                <output className={subtitle}>
                    {action.variables === 'refresh'
                        ? 'Library check requested.'
                        : 'Job returned to the queue.'}
                </output>
            )}
            <div
                role="group"
                aria-label="Jobs by status"
                className="grid grid-cols-2 overflow-hidden rounded-box border border-line sm:grid-cols-5 sm:divide-x sm:divide-line"
            >
                {data.counts.map(({ status, count }) => (
                    <button
                        key={status}
                        onClick={() => {
                            change(0);
                            setState(state === status ? undefined : status);
                        }}
                        aria-pressed={state === status}
                        className="text-left capitalize outline-accent hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 aria-pressed:bg-press"
                    >
                        <Metric
                            title={status}
                            value={count}
                            className={
                                (status === 'failed' || status === 'stalled') && count
                                    ? '[&_strong]:text-err'
                                    : undefined
                            }
                        />
                    </button>
                ))}
            </div>
            <StorageHealth manage={admin} account={user?.email} />
            <div className="grid gap-4 md:grid-cols-2">
                <section className="flex flex-col gap-3 rounded-box border border-line p-4">
                    <div className="flex items-center justify-between">
                        <h2 className="text-body font-semibold">Search coverage</h2>
                        <span className={subtitle}>
                            {c.error
                                ? 'Check interrupted. Trying again.'
                                : c.checked
                                  ? dateTime(c.checked)
                                  : 'First check in progress'}
                        </span>
                    </div>
                    {(
                        [
                            ['Projects checked', c.done, c.total],
                            ['Images scanned', c.read, c.eligible]
                        ] as const
                    ).map(([title, n, max]) => (
                        <div className="flex flex-col gap-1.5" key={title}>
                            <div className="flex justify-between text-ui">
                                <span>{title}</span>
                                <span className="font-mono">
                                    {n.toLocaleString()} / {max.toLocaleString()}
                                </span>
                            </div>
                            <div className="h-1.5 overflow-hidden rounded-full bg-line">
                                <div
                                    className="h-full rounded-full bg-text-2"
                                    style={{
                                        width: (max ? Math.min((n / max) * 100, 100) : 0) + '%'
                                    }}
                                />
                            </div>
                        </div>
                    ))}
                    <p className={subtitle}>
                        {c.assets.toLocaleString()} {c.assets === 1 ? 'media file' : 'media files'}{' '}
                        · {c.empty} {c.empty === 1 ? 'image' : 'images'} with no text · {c.skipped}{' '}
                        skipped
                    </p>
                </section>
                <section className="flex flex-col gap-3 rounded-box border border-line p-4">
                    <div className="flex items-center justify-between">
                        <h2 className="text-body font-semibold">Workers</h2>
                        <span className={subtitle}>
                            {data.workers.filter((w) => w.live).length} online · Last 24 hours
                        </span>
                    </div>
                    <div className="flex max-h-40 flex-col gap-3 overflow-auto">
                        {data.workers.length === 0 && (
                            <p className={subtitle}>No workers have checked in yet.</p>
                        )}
                        {data.workers.map((w) => (
                            <div className="flex items-center gap-2 text-ui" key={w.id}>
                                <CpuIcon size={17} />
                                <span className="font-medium">
                                    {w.kind === 'tiles' ? 'Deep Zoom' : 'Media and image text'}
                                </span>
                                <IdDetails
                                    ids={[
                                        ...(w.host ? [['Host', w.host] as const] : []),
                                        ['Worker', w.id] as const
                                    ]}
                                />
                                <Status
                                    className="ml-auto shrink-0"
                                    tone={w.live ? 'neutral' : 'warn'}
                                    icon={w.live ? undefined : WarningCircleIcon}
                                    title={'Last seen ' + dateTime(w.seen)}
                                >
                                    {w.live ? 'Online' : 'Offline'}
                                </Status>
                            </div>
                        ))}
                    </div>
                </section>
            </div>
            <div className="flex flex-wrap items-center gap-3">
                <h2 className="mr-auto text-body font-semibold">
                    {job ? 'Selected job' : 'Job history'}
                </h2>
                {job && (
                    <Button
                        variant="outline"
                        nativeButton={false}
                        render={<Link to="/admin/processing" search={{}} />}
                    >
                        Show all jobs
                    </Button>
                )}
                {state && (
                    <Button
                        variant="secondary"
                        onClick={() => {
                            change(0);
                            setState(undefined);
                        }}
                    >
                        Clear “{state}”
                    </Button>
                )}
                <FilterSelect
                    label="Job type"
                    all="All job types"
                    value={type ?? ''}
                    options={Object.entries(names) as [string, string][]}
                    onChange={(v) => {
                        change(0);
                        setType((v as Job['type']) || undefined);
                    }}
                />
            </div>
            <ResourceTable<Job>
                data={data.jobs}
                getId={(j) => j.id}
                empty={
                    <EmptyList
                        title={job ? 'Job unavailable' : 'No jobs to show'}
                        reset={
                            state || type || page
                                ? () => {
                                      setType(undefined);
                                      setState(undefined);
                                      change(0);
                                  }
                                : undefined
                        }
                    >
                        {job
                            ? 'Choose Show all jobs to return to the queue.'
                            : state || type
                              ? 'Clear filters to see the full queue.'
                              : 'New uploads and background scans appear here.'}
                    </EmptyList>
                }
                columns={[
                    {
                        header: 'Job',
                        cell: ({ row: { original: j } }) => (
                            <div className="max-w-72">
                                <div className="truncate font-medium" title={j.file}>
                                    {j.file ?? names[j.type]}
                                </div>
                                <div className="truncate text-ui text-text-2">
                                    {names[j.type]}
                                    {j.project ? ' · ' + j.project : ''}
                                </div>
                            </div>
                        )
                    },
                    {
                        header: 'Status',
                        cell: ({ row: { original: j } }) => (
                            <Status
                                className="capitalize"
                                tone={
                                    j.status === 'failed' || j.status === 'stalled'
                                        ? 'err'
                                        : 'neutral'
                                }
                                icon={
                                    j.status === 'failed' || j.status === 'stalled'
                                        ? WarningCircleIcon
                                        : undefined
                                }
                            >
                                {j.status}
                            </Status>
                        )
                    },
                    { header: 'Submitted', cell: ({ row }) => dateTime(row.original.created) },
                    {
                        header: 'Duration',
                        cell: ({ row: { original: j } }) =>
                            j.duration == null ? '—' : (j.duration / 1000).toFixed(1) + ' s'
                    },
                    {
                        header: 'Tries',
                        cell: ({ row: { original: j } }) => j.attempts + ' / ' + j.max
                    },
                    {
                        header: 'Details',
                        cell: ({ row: { original: j } }) => (
                            <div className="flex flex-col items-start gap-1">
                                <span>
                                    {!j.available && j.status === 'queued'
                                        ? 'Waiting for an eligible worker'
                                        : j.detail}
                                </span>
                                <IdDetails ids={[['Job', j.id]]} />
                            </div>
                        )
                    },
                    {
                        id: 'retry',
                        header: '',
                        cell: ({ row: { original: j } }) =>
                            admin && j.reencode ? (
                                <Button
                                    variant="outline"
                                    disabled={encode.isPending}
                                    onClick={() => setConfirm('encode:' + j.id)}
                                >
                                    Re-encode copy
                                </Button>
                            ) : (
                                admin &&
                                ['stalled', 'failed'].includes(j.status) && (
                                    <Button
                                        variant="outline"
                                        disabled={action.isPending}
                                        onClick={() => setConfirm(j.id)}
                                    >
                                        Try again
                                    </Button>
                                )
                            )
                    }
                ]}
            />
            <Pages page={page} more={data.more} change={change} />
        </>
    );
}

/** Identifiers for whoever needs them, folded under *Details* (A06). */
function IdDetails({ ids }: { ids: readonly (readonly [string, string])[] }) {
    return (
        <details className="min-w-0 text-xs text-text-2">
            <summary className="cursor-pointer select-none">Details</summary>
            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2 font-mono">
                {ids.map(([label, value]) => (
                    <Fragment key={label}>
                        <dt className="font-sans">{label}</dt>
                        <dd className="truncate">{value}</dd>
                    </Fragment>
                ))}
            </dl>
        </details>
    );
}
