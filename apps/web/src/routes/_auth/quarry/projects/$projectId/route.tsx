import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Outlet, useMatches, useNavigate } from '@tanstack/react-router';

import { ProjectUnavailable } from '~/components/ProjectUnavailable';
import { StudioShell, useStudioFormat, type StudioPage } from '~/components/StudioShell';
import { EditorEngine } from '~/lib/editorEngine';
import { useEditorStore } from '~/lib/editorStore';
import { sourceSearch } from '~/lib/sourceRequest';
import { sameStudioDraft } from '~/lib/studioLinks';
import { z } from '~/lib/zod';
import { commitQueryOptions, projectQueryOptions } from '~/server/projects.queries';

export const Route = createFileRoute('/_auth/quarry/projects/$projectId')({
    validateSearch: z.object({
        branch: z
            .string()
            .regex(/^[a-f0-9]{32}$/)
            .optional()
            .catch(undefined),
        ...sourceSearch
    }),
    loader: async ({ context, params }) => {
        const project = await context.queryClient.query({
            ...projectQueryOptions(params.projectId),
            staleTime: 'static'
        });
        return {
            projectName: project?.name ?? 'Project'
        };
    },
    notFoundComponent: ProjectUnavailable,
    component: ProjectLayout,
    head: ({ loaderData }) => ({
        meta: [{ title: `${loaderData?.projectName ?? 'Project'} · Studio · Vizzy Studio` }]
    })
});

const PAGES: Record<string, StudioPage> = {
    source: 'edit',
    media: 'media',
    versions: 'versions',
    run: 'run',
    settings: 'settings',
    controller: 'settings',
    audits: 'overview'
};

/** Every project page sits in the Studio shell: the context bar and the project menu. */
function ProjectLayout() {
    const { projectId } = Route.useParams();
    const { branch, returnFormat, returnSlide, focusLayer, focusEntry } = Route.useSearch();
    const navigate = useNavigate();
    // From the rendered match, not the location: a pending navigation must not move the menu.
    const page = useMatches({
        select: (matches) =>
            (matches.at(-1)?.routeId ?? '').split('/$projectId/')[1]?.replace(/\/$/, '') ?? ''
    });
    const source = page === 'source';
    // The slide kept live from Slides or Split (finding 33): its modes return to it as it is.
    const kept = useEditorStore((s) =>
        s.projectId === projectId && s.commitId && s.activeSlideId
            ? s.commitId + '/' + s.activeSlideId
            : null
    );
    const [commit, slide] = kept?.split('/') ?? [];
    const { data: project } = useSuspenseQuery(projectQueryOptions(projectId));
    const fallback = useStudioFormat(project);
    const format =
        source && project.stages.some((s) => !s.archivedAt && s.id === returnFormat)
            ? returnFormat!
            : fallback;
    const origin =
        source && format === returnFormat
            ? { slide: returnSlide, focusLayer, focusEntry }
            : undefined;
    const { data: copy } = useQuery({ ...commitQueryOptions(commit ?? ''), enabled: false });
    const editing =
        source &&
        commit &&
        slide &&
        (!origin?.slide || origin.slide === slide) &&
        sameStudioDraft(copy, projectId, format, branch) &&
        EditorEngine.getInstance().holds(projectId, commit)
            ? { commit, slide }
            : undefined;
    return (
        <StudioShell
            projectId={projectId}
            current={PAGES[page] ?? 'overview'}
            mode={source ? 'source' : undefined}
            editing={editing}
            format={format}
            returnTo={origin}
            onFormat={
                source
                    ? (stage) =>
                          void navigate({
                              to: '.',
                              search: { branch, returnFormat: stage }
                          } as never)
                    : undefined
            }
            branch={branch ?? ''}
            onBranch={(key) =>
                source
                    ? // Source keeps one editing session per branch: open the branch afresh.
                      window.location.assign(
                          '/quarry/projects/' +
                              projectId +
                              '/source' +
                              (key ? '?branch=' + key : '')
                      )
                    : void navigate({
                          to: '.',
                          search: (old: { branch?: string }) => ({
                              ...old,
                              branch: key || undefined
                          })
                      })
            }
        >
            <div
                data-scroll-restoration-id="project-content"
                className={source ? 'h-full min-h-0' : 'h-full overflow-y-auto'}
            >
                <Outlet />
            </div>
        </StudioShell>
    );
}
