import { LockIcon } from '@phosphor-icons/react';
import { authQueryOptions } from '@repo/auth/tanstack/queries';
import { Button } from '@repo/ui/components/button';
import { EmptyState, ErrorNotice, LoadingNotice } from '@repo/ui/components/feedback';
import {
    ResizableHandle,
    ResizablePanel,
    ResizablePanelGroup
} from '@repo/ui/components/resizable';
import { cn } from '@repo/ui/lib/utils';
import { useSuspenseQuery } from '@tanstack/react-query';
import {
    createFileRoute,
    Link,
    useNavigate,
    useParams,
    useRouter,
    useSearch
} from '@tanstack/react-router';
import { useEffect } from 'react';

import { EditorBarActions } from '~/components/editor/EditorBarActions';
import { EditorInspector } from '~/components/editor/EditorInspector';
import { EditorReadOnly } from '~/components/editor/editorReadOnly';
import { useInspectorPanel } from '~/components/editor/inspectorPanel';
import { MainBoard } from '~/components/MainBoard';
import { SlideList } from '~/components/SlideList';
import { SourceWorkspace } from '~/components/SourceWorkspace';
import { lastEditMode } from '~/components/StudioShell';
import { StudioWorkspace } from '~/components/StudioWorkspace';
import { useFontsState } from '~/hooks/useFonts';
import { EditorColourPaletteProvider } from '~/lib/editorColourPalette';
import { releaseEditorScope } from '~/lib/editorScope';
import { useEditorStore } from '~/lib/editorStore';
import { canEditIn } from '~/lib/projectRole';
import { sourceEntryOf } from '~/lib/sourceRequest';
import { commitQueryOptions, projectQueryOptions } from '~/server/projects.queries';

export const Route = createFileRoute('/_auth/quarry/editor/$projectId/$commitId/$slideId')({
    loader: async ({ context, params }) => {
        const [project, commit] = await Promise.all([
            context.queryClient.query({
                ...projectQueryOptions(params.projectId),
                staleTime: 'static'
            }),
            context.queryClient.query({
                ...commitQueryOptions(params.commitId),
                staleTime: 'static'
            })
        ]);
        if (!project || commit.projectId !== params.projectId) {
            throw new Error(
                'This link points to a slide in another project. Open the project from Studio instead.'
            );
        }
        const stage = project.stages.find(({ id }) => id === commit.stageId);
        if (!stage)
            throw new Error(
                'This presentation no longer exists. Open the project to choose another one.'
            );
        if (stage.archivedAt)
            throw new Error('This presentation is archived, so its slides can’t be edited.');
        return {
            projectName: project.name,
            stageName: stage.name
        };
    },
    head: ({ loaderData }) => ({
        meta: [
            {
                title: `Slides · ${loaderData?.stageName ? `${loaderData.stageName} · ` : ''}${
                    loaderData?.projectName ?? 'Project'
                } · Vizzy Studio`
            }
        ]
    }),
    component: SlideEditor
});

function SlideEditor() {
    const { projectId, commitId, slideId } = useParams({
        from: '/_auth/quarry/editor/$projectId/$commitId/$slideId'
    });
    const { data: project } = useSuspenseQuery(projectQueryOptions(projectId));

    // A custom-render project draws its own slides (STU-P-41).
    if (project.customRenderUrl) {
        return (
            <div className="flex h-full items-center justify-center p-6">
                <EmptyState
                    icon={LockIcon}
                    title="These slides are made outside Vizzy"
                    body={
                        <>
                            Displays show the web page at{' '}
                            <span className="font-mono">{project.customRenderUrl}</span>. Change the
                            slides there; they can’t be edited in Vizzy.
                        </>
                    }
                    action={
                        <Button
                            variant="outline"
                            nativeButton={false}
                            render={
                                <Link
                                    to="/quarry/projects/$projectId/settings"
                                    params={{ projectId }}
                                />
                            }
                        >
                            Open project settings
                        </Button>
                    }
                />
            </div>
        );
    }

    return <SlideEditorFontsGate projectId={projectId} commitId={commitId} slideId={slideId} />;
}

function SlideEditorFontsGate(props: { projectId: string; commitId: string; slideId: string }) {
    const { ready, failed, retry } = useFontsState(props.projectId);

    return (
        <div className="relative h-full">
            <div className="h-full" inert={!ready}>
                <SlideEditorInner {...props} />
            </div>
            {!ready && (
                <div className="absolute inset-0 z-50 flex items-center justify-center bg-surround p-6">
                    {failed ? (
                        <ErrorNotice
                            title="Could not load project fonts"
                            body="Until they load, text shows in a standard font. Try again, or check the fonts in Media."
                            onRetry={retry}
                            action={
                                <Button
                                    variant="ghost"
                                    nativeButton={false}
                                    render={
                                        <Link
                                            to="/quarry/projects/$projectId/media"
                                            params={{ projectId: props.projectId }}
                                        />
                                    }
                                >
                                    Fonts in Media
                                </Button>
                            }
                        />
                    ) : (
                        <LoadingNotice>Loading this project’s fonts…</LoadingNotice>
                    )}
                </div>
            )}
        </div>
    );
}

function SlideEditorInner({
    projectId,
    commitId,
    slideId
}: {
    projectId: string;
    commitId: string;
    slideId: string;
}) {
    const search = useSearch({ from: '/_auth/quarry/editor' });
    const { data: commit } = useSuspenseQuery(commitQueryOptions(commitId));
    const { data: project } = useSuspenseQuery(projectQueryOptions(projectId));
    const { data: user } = useSuspenseQuery(authQueryOptions());
    // A project viewer looks at the slides only: no inspector, no code (decision 100).
    const readOnly = !canEditIn(project, user);
    const mode = readOnly
        ? 'slides'
        : (search.mode ?? (lastEditMode(projectId) === 'split' ? 'split' : 'slides'));
    const branch = commit.workspaceBranch ?? null;
    const loadProject = useEditorStore((s) => s.loadProject);
    const live = useEditorStore((s) => !!s.boundWallId);
    const inspector = useInspectorPanel();
    const navigate = useNavigate();
    // Split applies to the selected live element: choosing one, or opening Split with one
    // selected, opens its file there (through the address, like every other way in).
    const selected = useEditorStore((s) =>
        s.selectedLayerIds.length === 1 ? s.selectedLayerIds[0] : null
    );
    const selectedEntry = useEditorStore((s) =>
        selected ? sourceEntryOf(s.layers.get(Number(selected))) : null
    );
    useEffect(() => {
        if (search.file || search.create || mode !== 'split' || !selectedEntry) return;
        void navigate({
            to: '.',
            search: (prev: Record<string, unknown>) => ({ ...prev, entry: selectedEntry }),
            replace: true
        } as never);
    }, [mode, selected, selectedEntry, navigate, search.file, search.create]);

    // Resolve only against this working copy after hydration. IDs can be reused
    // on another slide or after a merge, so also verify the entry name.
    const loaded = useEditorStore(
        (s) => !s.loading && s.commitId === commitId && s.activeSlideId === slideId
    );
    useEffect(() => {
        if (!loaded || !search.focusLayer || !search.focusEntry || readOnly) return;
        const state = useEditorStore.getState();
        if (sourceEntryOf(state.layers.get(Number(search.focusLayer))) === search.focusEntry)
            useEditorStore.setState({
                selectedLayerIds: [search.focusLayer],
                lastSelectedLayerId: search.focusLayer
            });
        void navigate({
            to: '.',
            search: (prev: Record<string, unknown>) => ({
                ...prev,
                focusEntry: undefined,
                focusLayer: undefined
            }),
            replace: true
        } as never);
    }, [loaded, search.focusLayer, search.focusEntry, readOnly, navigate]);

    // Load project from commit DAG on mount (slideId only used for initial load)
    useEffect(() => {
        loadProject(projectId, commitId, slideId);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectId, commitId, loadProject]);

    // Leave the live scope when navigating away from the editor; Source keeps it (finding 33).
    const router = useRouter();
    useEffect(() => {
        return () => {
            useEditorStore.setState((state) => ({ placementEpoch: state.placementEpoch + 1 }));
            releaseEditorScope(projectId, router.state.location.pathname);
        };
    }, [projectId, router]);

    // The canvas and the inspector; LIVE draws the signal frame round them (S15).
    const panels = (
        <div
            className={cn(
                'h-full min-h-0 min-w-0',
                live && 'outline-2 -outline-offset-2 outline-signal-frame'
            )}
        >
            {readOnly ? (
                <MainBoard />
            ) : inspector.narrow ? (
                <div className="relative h-full min-h-0">
                    <MainBoard />
                    {!inspector.hidden && (
                        <div className="absolute inset-y-0 right-0 z-30 w-80 max-w-full border-l border-line shadow-pop">
                            <EditorInspector projectId={projectId} onClose={inspector.toggle} />
                        </div>
                    )}
                </div>
            ) : inspector.hidden ? (
                <MainBoard />
            ) : (
                <ResizablePanelGroup
                    orientation="horizontal"
                    remember="editor-inspector"
                    panelIds={['editor-canvas', 'editor-inspector']}
                    className="h-full min-h-0 w-full overflow-hidden"
                >
                    <ResizablePanel id="editor-canvas" minSize={280} className="min-h-0 min-w-0">
                        <MainBoard />
                    </ResizablePanel>
                    <ResizableHandle aria-label="Resize inspector" />
                    <ResizablePanel
                        id="editor-inspector"
                        defaultSize={320}
                        minSize={260}
                        maxSize="45%"
                        groupResizeBehavior="preserve-pixel-size"
                        className="min-h-0 border-l border-line"
                    >
                        <EditorInspector projectId={projectId} />
                    </ResizablePanel>
                </ResizablePanelGroup>
            )}
        </div>
    );

    // Slides and Split share the Studio's one left panel (decision 72). In Split, the chosen file's
    // source opens under the slide.
    return (
        <EditorReadOnly value={readOnly}>
            <EditorColourPaletteProvider>
                <EditorBarActions canEdit={!readOnly} />
                <StudioWorkspace mode={mode} slides={<SlideList />}>
                    {mode === 'split' ? (
                        <ResizablePanelGroup orientation="vertical" remember="studio-split">
                            <ResizablePanel id="split-slide" defaultSize="60%" minSize={160}>
                                {panels}
                            </ResizablePanel>
                            <ResizableHandle aria-label="Resize slide and source" />
                            <ResizablePanel id="split-source" minSize={160}>
                                <SourceWorkspace projectId={projectId} branch={branch} embedded />
                            </ResizablePanel>
                        </ResizablePanelGroup>
                    ) : (
                        panels
                    )}
                </StudioWorkspace>
            </EditorColourPaletteProvider>
        </EditorReadOnly>
    );
}
