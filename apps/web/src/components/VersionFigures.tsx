import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { workspace } from '~/lib/workspaceClient';

type Figures = Awaited<
    ReturnType<typeof import('~/server/workspace/versionPreview').versionPreview>
>;

/** Use immutable version numbers even when another editor changes the selected branch. */
export function VersionFigures({
    project,
    version,
    format,
    expanded = false
}: {
    project: string;
    version: number;
    format: string;
    expanded?: boolean;
}) {
    const [open, setOpen] = useState(expanded);
    const [offset, setOffset] = useState(0);
    const query = useQuery({
        queryKey: ['version-figures', project, format, version, offset, expanded],
        queryFn: () =>
            workspace<Figures>(
                project,
                'version-preview?' +
                    new URLSearchParams({
                        format,
                        version: String(version),
                        offset: String(offset),
                        source: expanded ? '0' : '1'
                    })
            ),
        enabled: open,
        retry: false,
        refetchInterval: (q) =>
            q.state.data?.previews.some((p) => p.pending) && q.state.dataUpdateCount < 12
                ? 5000
                : false,
        staleTime: 15000
    });
    const data = query.data;
    return (
        <span className="mt-1 block min-w-0 text-xs text-text-2">
            {expanded ? (
                <b>Version {version}</b>
            ) : (
                <button
                    type="button"
                    className="underline underline-offset-2"
                    aria-expanded={open}
                    onClick={() => setOpen(!open)}
                >
                    {open ? 'Hide changes' : 'Slides and code changes'}
                </button>
            )}
            {open &&
                (data ? (
                    <span className="mt-1 block">
                        {!expanded && (
                            <span className="block">
                                {data.changes
                                    ? data.changes.added +
                                          data.changes.edited +
                                          data.changes.removed ===
                                      0
                                        ? 'Slides unchanged'
                                        : data.changes.added +
                                          ' added · ' +
                                          data.changes.edited +
                                          ' edited · ' +
                                          data.changes.removed +
                                          ' removed'
                                    : 'Earlier slides unavailable'}
                                {' · '}
                                {data.source ?? 'Code comparison unavailable'}
                            </span>
                        )}
                        <span className="my-2 flex flex-wrap gap-2">
                            {data.previews.map((item, i) => (
                                <span key={item.id} className="block w-36 min-w-0">
                                    <img
                                        className="h-20 w-full rounded border border-line bg-black object-contain"
                                        src={item.image}
                                        alt={
                                            (item.rendered ? 'Wall view of ' : 'Layout of ') +
                                            item.name
                                        }
                                    />
                                    <span className="block truncate">
                                        {offset + i + 1}. {item.name}
                                    </span>
                                    <span className="block text-text-3">
                                        {item.rendered
                                            ? item.source === 'sample'
                                                ? 'Sample data'
                                                : item.source === 'simulation'
                                                  ? 'Simulated'
                                                  : 'Wall view'
                                            : item.pending
                                              ? 'Preparing wall view…'
                                              : 'Layout only'}
                                        {item.updated
                                            ? ' · Data from ' +
                                              new Date(item.updated).toLocaleString()
                                            : null}
                                    </span>
                                </span>
                            ))}
                        </span>
                        {data.total > 4 && (
                            <span className="my-1 flex gap-3">
                                <button
                                    type="button"
                                    className="underline disabled:opacity-40"
                                    disabled={!offset}
                                    onClick={() => setOffset(offset - 4)}
                                >
                                    Previous slides
                                </button>
                                <button
                                    type="button"
                                    className="underline disabled:opacity-40"
                                    disabled={offset + 4 >= data.total}
                                    onClick={() => setOffset(offset + 4)}
                                >
                                    Next slides
                                </button>
                            </span>
                        )}
                        {data.previews.some((item) => !item.rendered) &&
                            'Layout previews use labels for media and programs.'}
                    </span>
                ) : query.isError ? (
                    <span role="alert" className="block">
                        No layout preview available for this version and format.
                    </span>
                ) : (
                    <span role="status" className="block">
                        Loading slide layouts…
                    </span>
                ))}
        </span>
    );
}
