import { WarningIcon, XCircleIcon } from '@phosphor-icons/react';
import { authQueryOptions } from '@repo/auth/tanstack/queries';
import type { StageLayout } from '@repo/db/schema';
import { Button } from '@repo/ui/components/button';
import { DateDisplay } from '@repo/ui/components/date-display';
import { PageHead, SectionHead } from '@repo/ui/components/page-head';
import { cn } from '@repo/ui/lib/utils';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { useState } from 'react';

import { PublishDialog, useMayPublish } from '~/components/PublishDialog';
import { lastEditMode, STUDIO_PAGE, useStudioFormat } from '~/components/StudioShell';
import { canViewProjectAudits, isAdmin } from '~/lib/authz';
import { mediaFailureText } from '~/lib/mediaFailure';
import { canEditIn, formatLabel } from '~/lib/projectRole';
import { editLink } from '~/lib/studioLinks';
import { recentActivity, releaseName, versionsOf } from '~/lib/versions';
import { workspace } from '~/lib/workspaceClient';
import { $failedMedia } from '~/server/projects.fns';
import { commitsQueryOptions, projectQueryOptions } from '~/server/projects.queries';
import type { deployment } from '~/server/workspace/deployment';
import type { deploymentOverview } from '~/server/workspace/deploymentOverview';

export const Route = createFileRoute('/_auth/quarry/projects/$projectId/')({
    loader: async ({ context, params }) => {
        const project = await context.queryClient.query({
            ...projectQueryOptions(params.projectId),
            staleTime: 'static'
        });
        return { projectName: project?.name ?? 'Project' };
    },
    head: ({ loaderData }) => ({
        meta: [{ title: `${loaderData?.projectName ?? 'Project'} · Vizzy Studio` }]
    }),
    component: Overview
});

type Deployment = ReturnType<typeof deploymentOverview<Awaited<ReturnType<typeof deployment>>>>;

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** S04 Overview (decision 57): presentations and details beside what needs attention and recent activity. */
function Overview() {
    const { projectId } = Route.useParams();
    const { branch } = Route.useSearch();
    const { data: project } = useSuspenseQuery(projectQueryOptions(projectId));
    const { data: user } = useSuspenseQuery(authQueryOptions());
    const stageId = useStudioFormat(project);
    const stage = project.stages.find((s) => s.id === stageId)!;
    const editor = canEditIn(project, user);
    const commits = useQuery(commitsQueryOptions(projectId, stageId));
    const versions = commits.data ? versionsOf(commits.data, stage) : [];
    const release = versions.find((v) => v.id === stage.publishedCommitId);
    const draft = versions.find((v) => v.working && (v.workspaceBranch ?? '') === (branch ?? ''));

    const mode = lastEditMode(projectId);
    const releaseLine = !stage.publishedCommitId
        ? 'No release yet'
        : project.customRenderUrl || !release
          ? 'Visitors can choose it in the Gallery'
          : 'Published ' + lowerFirst(releaseName(release)) + ' is in the Gallery';

    return (
        <div className={cn(STUDIO_PAGE, 'flex flex-col gap-8')}>
            <PageHead
                title={project.name}
                description={
                    <>
                        {draft?.updatedAt && (
                            <>
                                Draft saved <DateDisplay value={draft.updatedAt} fallback="" />
                                {' · '}
                            </>
                        )}
                        {releaseLine}
                    </>
                }
                actions={
                    project.customRenderUrl ? null : editor ? (
                        <Button
                            size="lg"
                            nativeButton={false}
                            render={
                                <Link
                                    {...editLink(projectId, mode, {
                                        branch,
                                        format: stageId
                                    })}
                                />
                            }
                        >
                            {mode === 'source'
                                ? 'Edit source'
                                : mode === 'split'
                                  ? 'Edit slides and source'
                                  : draft?.updatedAt
                                    ? 'Continue editing slides'
                                    : 'Edit slides'}
                        </Button>
                    ) : (
                        // A project viewer looks at the slides in a read-only editor (decision 100).
                        <Button
                            size="lg"
                            variant="outline"
                            nativeButton={false}
                            render={
                                <Link {...editLink(projectId, 'slides', { format: stageId })} />
                            }
                        >
                            View slides
                        </Button>
                    )
                }
            />
            <div className="grid items-start gap-10 lg:grid-cols-[minmax(0,1fr)_20rem]">
                <div className="flex flex-col gap-8">
                    <Presentations project={project} />
                    <ReadOnlyDetails project={project} projectId={projectId} editor={editor} />
                </div>
                <aside className="flex flex-col gap-8">
                    {editor && <NeedsAttention projectId={projectId} stageId={stageId} />}
                    <section aria-labelledby="recent-activity">
                        <SectionHead
                            id="recent-activity"
                            title="Recent activity"
                            aside={
                                <span className="flex gap-3">
                                    <Link
                                        to="/quarry/projects/$projectId/versions"
                                        params={{ projectId }}
                                        search={(old) => ({ branch: old.branch })}
                                        className="hover:text-text"
                                    >
                                        See all versions
                                    </Link>
                                    {canViewProjectAudits(user) && (
                                        <Link
                                            to="/quarry/projects/$projectId/audits"
                                            params={{ projectId }}
                                            search={(old) => ({ branch: old.branch })}
                                            className="hover:text-text"
                                        >
                                            Activity
                                        </Link>
                                    )}
                                </span>
                            }
                        />
                        {commits.isPending ? (
                            <p className="text-text-2">Loading recent versions…</p>
                        ) : (
                            <ul className="flex flex-col divide-y divide-line">
                                {recentActivity(versions).map((line) => (
                                    <li
                                        key={line.id}
                                        className="flex items-baseline justify-between gap-3 py-2"
                                    >
                                        <span className="min-w-0">
                                            <span className="font-medium">{line.who}</span>{' '}
                                            {line.what}
                                        </span>
                                        <DateDisplay
                                            className="shrink-0 text-text-2"
                                            value={line.at}
                                            fallback=""
                                        />
                                    </li>
                                ))}
                                {!versions.length && (
                                    <li className="py-2 text-text-2">Nothing saved yet.</li>
                                )}
                            </ul>
                        )}
                    </section>
                </aside>
            </div>
        </div>
    );
}

/**
 * The project's details, read here; editors change them in Settings (flow review 17), so Overview
 * never repeats the New project form.
 */
function ReadOnlyDetails({
    project,
    projectId,
    editor
}: {
    project: { authorOrganisation: string; description: string; tags: string[] };
    projectId: string;
    editor: boolean;
}) {
    return (
        <section aria-labelledby="project-details" className="flex flex-col gap-4">
            <SectionHead
                id="project-details"
                title="Details"
                aside={
                    editor ? (
                        <Link
                            to="/quarry/projects/$projectId/settings"
                            params={{ projectId }}
                            search={(old) => ({ branch: old.branch })}
                            hash="details"
                            className="hover:text-text"
                        >
                            Change in Settings
                        </Link>
                    ) : undefined
                }
            />
            <dl className="grid gap-4 md:grid-cols-2">
                <div>
                    <dt className="text-text-2">Organisation</dt>
                    <dd>{project.authorOrganisation || '—'}</dd>
                </div>
                <div>
                    <dt className="text-text-2">Tags</dt>
                    <dd>{project.tags.join(', ') || '—'}</dd>
                </div>
                <div className="md:col-span-2">
                    <dt className="text-text-2">Description</dt>
                    <dd className="whitespace-pre-wrap">{project.description || '—'}</dd>
                </div>
            </dl>
        </section>
    );
}

/** The project's presentations, one per display size, each with what is in the Gallery. */
function Presentations({
    project
}: {
    project: {
        stages: {
            id: string;
            name: string;
            order: number;
            archivedAt?: number | null;
            publishedCommitId?: string | null;
            layout: StageLayout;
        }[];
    };
}) {
    const stages = project.stages.filter((s) => !s.archivedAt).sort((a, b) => a.order - b.order);
    return (
        <section aria-labelledby="presentations" className="flex flex-col gap-3">
            <SectionHead id="presentations" title="Presentations" />
            <ul className="divide-y divide-line border-y border-line">
                {stages.map((stage) => (
                    <li key={stage.id} className="flex items-baseline justify-between gap-3 py-2">
                        <span className="min-w-0 truncate">
                            <span className="font-medium">{stage.name}</span>{' '}
                            <span className="font-mono text-text-2">
                                {formatLabel(stage.layout)}
                            </span>
                        </span>
                        <span className="shrink-0 text-text-2">
                            {stage.publishedCommitId ? 'In the Gallery' : 'No release yet'}
                        </span>
                    </li>
                ))}
            </ul>
        </section>
    );
}

/**
 * Needs attention, with the publication overview (STU-P-18): walls showing the release,
 * services running, walls left on an earlier release and per-version problems.
 */
function NeedsAttention({ projectId, stageId }: { projectId: string; stageId: string }) {
    const { data: user } = useSuspenseQuery(authQueryOptions());
    const { branch } = Route.useSearch();
    const mayPublish = useMayPublish();
    const [publishing, setPublishing] = useState(false);
    const { data, error } = useQuery({
        queryKey: ['workspace-runtime', projectId],
        queryFn: () => workspace<Deployment>(projectId, 'runtime'),
        refetchInterval: 30000,
        retry: false
    });
    const media = useQuery({
        queryKey: ['projects', projectId, 'failed-media'],
        queryFn: () => $failedMedia({ data: { projectId } }),
        refetchInterval: 30000
    });
    const failed = media.data;
    const first = failed?.newest[0];
    const released = new Set(data?.stages.map((s) => s.commit).filter(Boolean));
    const earlier = data?.walls.filter((w) => !released.has(w.commit)).length ?? 0;
    const problems = data?.revisions.filter((r) => r.problem) ?? [];
    const running = data?.services.filter((s) => s.status === 'Running').length ?? 0;
    const items = [
        ...(failed && first
            ? [
                  {
                      key: 'media',
                      tone: 'err' as const,
                      text: `${failed.count} media ${failed.count === 1 ? 'file' : 'files'} failed: ${first.name} ${mediaFailureText(first.code).about}.`,
                      action: (
                          <Button
                              variant="outline"
                              size="sm"
                              nativeButton={false}
                              render={
                                  <Link
                                      to="/quarry/projects/$projectId/media"
                                      params={{ projectId }}
                                      search={(old) => ({ branch: old.branch })}
                                  />
                              }
                          >
                              Review
                          </Button>
                      )
                  }
              ]
            : []),
        ...(earlier
            ? [
                  {
                      key: 'earlier',
                      tone: 'warn' as const,
                      text: `${earlier} ${earlier === 1 ? 'display still shows' : 'displays still show'} an earlier release. Publish again to update ${earlier === 1 ? 'it' : 'them'}.`,
                      action: mayPublish && (
                          <Button variant="outline" size="sm" onClick={() => setPublishing(true)}>
                              Publish…
                          </Button>
                      )
                  }
              ]
            : []),
        ...problems.map((r) => ({
            key: r.commit,
            tone: 'err' as const,
            text: r.problem,
            action: (
                <Button
                    variant="outline"
                    size="sm"
                    nativeButton={false}
                    render={
                        <Link
                            to="/quarry/projects/$projectId/versions"
                            params={{ projectId }}
                            search={(old) => ({ branch: old.branch })}
                        />
                    }
                >
                    Open Versions
                </Button>
            )
        }))
    ];
    // Without the runtime overview only media failures can be listed.
    if (error && !items.length) return null;
    return (
        <section aria-labelledby="needs-attention">
            <SectionHead id="needs-attention" title="Needs attention" />
            {!data && !error ? (
                <p className="text-text-2">Checking which displays show this project…</p>
            ) : (
                <>
                    {data && (
                        <p className="mb-2 text-text-2">
                            {data.walls.length
                                ? `Showing on ${data.walls.length} ${data.walls.length === 1 ? 'display' : 'displays'} now`
                                : 'Not showing on any display right now'}
                            {data.services.length > 0 &&
                                ` · ${running} of ${data.services.length} background ${data.services.length === 1 ? 'service' : 'services'} running`}
                            {isAdmin(user?.role) && (
                                <>
                                    {' · '}
                                    <Link
                                        to="/quarry/projects/$projectId/run"
                                        params={{ projectId }}
                                        search={(old) => ({ branch: old.branch })}
                                        className="underline hover:text-text"
                                    >
                                        Server code
                                    </Link>
                                </>
                            )}
                        </p>
                    )}
                    {items.length ? (
                        <ul className="flex flex-col divide-y divide-line">
                            {items.map((item) => (
                                <li key={item.key} className="flex items-start gap-3 py-2">
                                    <span className="min-w-0 flex-1">
                                        <span className="block">{item.text}</span>
                                        <span
                                            className={
                                                item.tone === 'err'
                                                    ? 'inline-flex items-center gap-1 text-err'
                                                    : 'inline-flex items-center gap-1 text-warn'
                                            }
                                        >
                                            {item.tone === 'err' ? (
                                                <XCircleIcon aria-hidden className="size-4" />
                                            ) : (
                                                <WarningIcon aria-hidden className="size-4" />
                                            )}
                                            {item.tone === 'err' ? 'Error' : 'Warning'}
                                        </span>
                                    </span>
                                    {item.action}
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p>Nothing needs attention.</p>
                    )}
                </>
            )}
            {publishing && (
                <PublishDialog
                    branch={branch}
                    projectId={projectId}
                    stageId={stageId}
                    onClose={() => setPublishing(false)}
                />
            )}
        </section>
    );
}
