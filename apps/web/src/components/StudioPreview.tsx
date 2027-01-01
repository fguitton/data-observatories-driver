import { SidebarSimpleIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { navigateSlide, type Placement } from '~/lib/slideNavigation';
import type { Session } from '~/lib/studioLink';
import { workspace } from '~/lib/workspaceClient';

import { WorkspaceFrame } from './WorkspaceFrame';

/**
 * What the preview panel says when its build failed. The header already says the preview couldn’t
 * update; while the error is shown under the code the panel points there rather than repeating it,
 * and once that is hidden the panel gives the error's first line.
 */
/** How long a build's code may take to draw before the panel says it hasn't started. */
const START_WITHIN_MS = 12_000;

export function previewWaiting(error: string | undefined, errorShown: boolean) {
    if (!error) return undefined;
    return errorShown ? 'The reason is shown under the code.' : error.split('\n')[0];
}

export function StudioPreview({
    project,
    entry,
    paired,
    focusLayer,
    preview,
    session,
    sessionAt,
    continuous,
    toolbar,
    waiting,
    onStart
}: {
    continuous?: string;
    project: string;
    entry: string;
    paired?: string;
    focusLayer?: string;
    preview?: string;
    /** The panel's own header: build status, which presentation receives live edits, and hide. */
    toolbar?: { status: ReactNode; session?: ReactNode; hide: () => void };
    session?: Session;
    sessionAt?: number;
    /** What the panel says while there is no build to show (see `previewWaiting`). */
    waiting?: string;
    /** The build's code has mounted in the frame: only then is the preview ready. */
    onStart?: (preview: string) => void;
}) {
    const [together, pair] = useState(false);
    const [grid, showGrid] = useState(false);
    const [simulated, simulate] = useState<{ slide: string; at: number }>();
    const { data: choices = [], dataUpdatedAt } = useQuery({
        queryKey: ['studio-sessions', project],
        queryFn: () => workspace<Session[]>(project, 'sessions'),
        enabled: entry.startsWith('controller/') || together
    });
    const slides = choices.filter((s) => s.commit === session?.commit);
    const selected =
        slides.find((s) => s.slide === simulated?.slide && s.commit === session?.commit) ?? session;
    const [tile, setTile] = useState(0);
    const box = useRef<HTMLDivElement>(null);
    const [scale, resize] = useState(0);
    const controller = entry.startsWith('controller/');
    const layout = session?.layout ?? {
        columns: 1,
        rows: 1,
        screenWidth: 1920,
        screenHeight: 1080
    };
    const { columns, rows, screenWidth, screenHeight } = layout;
    const index = tile < columns * rows ? tile : 0;
    const col = index % columns,
        row = Math.floor(index / columns);
    const { commit, slide, program } = selected ?? {};
    const [position, place] = useState<{
        commit?: string;
        slide?: string;
        program: typeof program;
        placement?: Placement;
    }>();
    if (
        !position ||
        position.commit !== commit ||
        position.slide !== slide ||
        position.program !== program
    ) {
        place({
            commit,
            slide,
            program,
            placement: navigateSlide(position?.placement, {
                commitId: commit,
                slideId: slide,
                program,
                navigation: {
                    launchId: commit ?? '',
                    sequence: (position?.placement?.event.sequence ?? 0) + 1,
                    effectiveAt: Math.max(sessionAt ?? 0, dataUpdatedAt, simulated?.at ?? 0)
                }
            })
        });
    }
    const placement = position?.placement;
    const companion = together && paired;
    const screen = controller ? companion : entry;
    const remote = controller ? entry : companion;
    const element = !!screen && screen.startsWith('element/');
    const wall = !!screen && !element;
    const footprints = selected?.footprints?.filter((f) => f.entry === screen) ?? [];
    const footprint = footprints.find((f) => f.layer === focusLayer) ?? footprints[0];
    const across = grid && wall ? Math.min(2, columns) : 1;
    const down = grid && wall ? Math.min(2, rows) : 1;
    const startCol = Math.min(col, columns - across),
        startRow = Math.min(row, rows - down);
    const span = element ? Math.min(4, columns) : across;
    const width = footprint?.width ?? span * screenWidth,
        height = footprint?.height ?? (element ? rows : down) * screenHeight;
    const staged = wall || (element && !!session);
    useEffect(() => {
        const node = box.current;
        if (!node || !staged) return;
        const observer = new ResizeObserver(([{ contentRect: r }]) =>
            resize(Math.min(r.width / width, r.height / height))
        );
        observer.observe(node);
        return () => observer.disconnect();
    }, [width, height, staged]);
    const frameKey = wall
        ? [commit, index, columns, rows, screenWidth, screenHeight].join('/')
        : entry;
    // Which build's code has drawn in the frame, and whether it is overdue.
    const [started, setStarted] = useState('');
    const [overdue, setOverdue] = useState('');
    const current = preview ? preview + '/' + frameKey : '';
    useEffect(() => {
        if (!current || started === current) return;
        const timer = setTimeout(() => setOverdue(current), START_WITHIN_MS);
        return () => clearTimeout(timer);
    }, [current, started]);
    const ready = () => {
        setStarted(current);
        onStart?.(preview!);
    };
    const controllerFrame = remote && preview && (
        <WorkspaceFrame
            key={remote}
            project={project}
            entry={remote}
            preview={preview}
            continuous={continuous}
            controller
            started={controller ? ready : undefined}
            actions={{
                active: slide ?? '',
                sequence: placement?.event.sequence ?? 0,
                slides: slides.map((s) => ({ id: s.slide, name: s.name })),
                goTo: slides.length ? (id) => simulate({ slide: id, at: Date.now() }) : undefined
            }}
            slide={placement?.event}
        />
    );
    const frame =
        screen && preview
            ? Array.from({ length: across * down }, (_, i) => {
                  const x = startCol + (i % across),
                      y = startRow + Math.floor(i / across);
                  return (
                      <div
                          key={element ? screen : x + '/' + y}
                          className="relative h-full w-full overflow-hidden"
                          style={wall ? { width: screenWidth, height: screenHeight } : undefined}
                      >
                          <WorkspaceFrame
                              project={project}
                              entry={screen}
                              preview={preview}
                              continuous={continuous}
                              started={!controller && i === 0 ? ready : undefined}
                              slide={placement?.event}
                              context={
                                  wall
                                      ? {
                                            layout,
                                            row: y,
                                            col: x,
                                            parameters: placement?.event.current.parameters
                                        }
                                      : footprint
                                        ? { parameters: footprint.parameters }
                                        : undefined
                              }
                          />
                      </div>
                  );
              })
            : controllerFrame;
    if (!toolbar && !wall && !controller) return frame;
    return (
        <section aria-label="Draft preview" className="flex h-full min-h-0 flex-col bg-raised/30">
            <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-line bg-panel px-3 py-1.5 text-xs">
                {toolbar ? (
                    toolbar.status
                ) : (
                    <strong>
                        {controller
                            ? 'Controller'
                            : entry.startsWith('slide/')
                              ? 'Slide background'
                              : 'Full screen'}
                    </strong>
                )}
                <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
                    {toolbar?.session}
                    {paired && (
                        <Button
                            size="sm"
                            variant="outline"
                            aria-pressed={together}
                            onClick={() => pair(!together)}
                        >
                            {controller ? 'Display' : 'Controller'}
                        </Button>
                    )}
                    {wall && columns * rows > 1 && (
                        <Button
                            size="sm"
                            variant="outline"
                            aria-pressed={grid}
                            onClick={() => showGrid(!grid)}
                        >
                            Adjacent screens
                        </Button>
                    )}
                    {controller && (
                        <span className="truncate text-text-2">
                            {continuous
                                ? 'Buttons work here but don’t reach any display'
                                : 'Preview only · buttons do nothing here'}
                        </span>
                    )}
                </div>
                {toolbar && (
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        className="shrink-0"
                        aria-label="Hide preview"
                        title="Hide preview"
                        onClick={toolbar.hide}
                    >
                        <SidebarSimpleIcon className="rotate-180" />
                    </Button>
                )}
            </div>
            {staged && (
                <div className="flex shrink-0 items-baseline gap-2 px-3 pt-2 text-xs">
                    <strong>
                        {footprint
                            ? 'Layer ' + footprint.layer
                            : element
                              ? span === columns
                                  ? 'Whole display'
                                  : span === 1
                                    ? 'Column 1'
                                    : `Columns 1–${span}`
                              : grid
                                ? 'Adjacent screens'
                                : `Screen ${index + 1}`}
                    </strong>
                    <span className="text-text-2">
                        {footprint
                            ? footprint.width + ' × ' + footprint.height + ' px'
                            : element
                              ? rows === 1
                                  ? 'one row'
                                  : `all ${rows} rows`
                              : grid
                                ? 'From column ' + (startCol + 1) + ', row ' + (startRow + 1)
                                : `column ${col + 1}, row ${row + 1}`}
                    </span>
                </div>
            )}
            <div className="@container flex min-h-0 flex-1">
                <div
                    ref={box}
                    className="relative m-3 flex min-h-0 flex-1 items-center justify-center overflow-hidden"
                >
                    {!preview ? (
                        <p className="max-w-sm px-4 text-center text-sm text-text-2">
                            {waiting ?? 'Building the preview…'}
                        </p>
                    ) : !staged ? (
                        frame
                    ) : (
                        <div
                            className="bg-black"
                            style={{
                                position: 'absolute',
                                width,
                                height,
                                display: 'grid',
                                gridTemplateColumns: 'repeat(' + across + ',1fr)',
                                transform: 'scale(' + scale + ')'
                            }}
                        >
                            {frame}
                        </div>
                    )}
                    {preview && started !== current && (
                        <p className="absolute inset-x-3 bottom-3 rounded-ctl bg-panel/90 px-3 py-2 text-center text-xs text-text-2">
                            {overdue === current
                                ? 'The preview hasn’t started. Your draft is saved. Check the code for an error, or reload the page.'
                                : 'Starting the preview…'}
                        </p>
                    )}
                </div>
                {companion && (
                    <div className="relative my-3 mr-3 w-2/5 min-w-0 overflow-hidden rounded border border-line">
                        {controllerFrame}
                    </div>
                )}
            </div>
            {wall && (
                <div className="border-t border-line px-3 py-2 text-xs">
                    <fieldset
                        aria-label="Screen picker"
                        className="m-0 mx-auto grid max-h-24 gap-px overflow-hidden rounded-sm border-0 bg-line p-0"
                        style={{
                            gridTemplateColumns: `repeat(${columns}, 1fr)`,
                            aspectRatio: `${columns * screenWidth} / ${rows * screenHeight}`
                        }}
                    >
                        {Array.from({ length: columns * rows }, (_, i) => (
                            <button
                                key={i}
                                type="button"
                                aria-pressed={i === index}
                                aria-label={`Screen ${i + 1}, column ${(i % columns) + 1}, row ${Math.floor(i / columns) + 1}`}
                                className="min-h-1.5 bg-raised hover:bg-hover aria-pressed:bg-accent"
                                onClick={() => setTile(i)}
                            />
                        ))}
                    </fieldset>
                    <div className="mt-1.5 flex justify-between text-text-2">
                        <span>Pick a screen to preview it</span>
                        <span>
                            {columns} × {rows} · {screenWidth} × {screenHeight} px
                        </span>
                    </div>
                </div>
            )}
        </section>
    );
}
