import { Button } from '@repo/ui/components/button';
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogHeader,
    DialogTitle
} from '@repo/ui/components/dialog';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { workspace, type SourceBranch } from '~/lib/workspaceClient';

import { CodeDiff } from './CodeDiff';
import { VersionFigures } from './VersionFigures';

type HistoryPage = Awaited<ReturnType<import('@repo/db/collections').VersionsCollection['page']>>;
type Comparison = Extract<
    Awaited<ReturnType<typeof import('~/server/workspace/compareVersions').compareVersions>>,
    { changes: unknown }
>;
type Props = {
    project: string;
    branch: string;
    branches: SourceBranch[];
    formats: { id: string; name: string }[];
};

export function VersionComparison(props: Props) {
    const [open, setOpen] = useState(false);
    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
                Compare versions…
            </Button>
            {open && (
                <DialogContent size="lg">
                    <DialogHeader>
                        <DialogTitle>Compare saved versions</DialogTitle>
                    </DialogHeader>
                    <DialogBody>
                        <Compare {...props} />
                    </DialogBody>
                </DialogContent>
            )}
        </Dialog>
    );
}

function Compare({ project, branch, branches, formats }: Props) {
    const [choice, setChoice] = useState<{ from?: number; to?: number }>({});
    const [path, setPath] = useState('');
    const pages = useInfiniteQuery({
        queryKey: ['workspace-history', project, 'compare'],
        initialPageParam: null as number | null,
        queryFn: ({ pageParam }) =>
            workspace<HistoryPage>(
                project,
                'version-history' + (pageParam ? '?before=' + pageParam : '')
            ),
        getNextPageParam: (page) => page.before ?? undefined
    });
    const latest = useQuery({
        enabled: !!branch,
        queryKey: ['workspace-history', project, 'tips', branch],
        queryFn: () =>
            Promise.all(
                [branch, ''].map((key) =>
                    workspace<HistoryPage>(
                        project,
                        'version-history?branch=' + encodeURIComponent(key)
                    )
                )
            )
    });
    const history = pages.data?.pages.flatMap((page) => page.items) ?? [];
    const tip = latest.data?.[0]?.items[0],
        main = latest.data?.[1]?.items[0];
    const list = [
        ...new Map(
            [...history, ...(tip ? [tip] : []), ...(main ? [main] : [])].map((v) => [v.number, v])
        ).values()
    ];
    const from = choice.from ?? (branch ? main?.number : history[1]?.number);
    const to = choice.to ?? (branch ? tip?.number : history[0]?.number);
    const key = 'version-comparison?from=' + from + '&to=' + to;
    const diff = useQuery({
        queryKey: ['comparison', project, key],
        enabled: !!from && !!to && from !== to,
        retry: false,
        queryFn: () => workspace<Comparison>(project, key)
    });
    const source = useQuery({
        queryKey: ['comparison', project, key, path],
        enabled: !!path && diff.isSuccess,
        retry: false,
        queryFn: () =>
            workspace<{ before: string | null; after: string | null }>(
                project,
                key + '&path=' + encodeURIComponent(path)
            )
    });
    const error = pages.error ?? latest.error ?? diff.error;
    const result = diff.data;
    const name = (key: string) =>
        !key ? 'main' : (branches.find((b) => b.key === key)?.name ?? 'Archived experiment');
    return (
        <div className="grid min-w-0 gap-4 text-sm">
            <p className="text-text-2">
                Compare slides across all formats, code and program settings. Unsaved drafts and
                pushes since the last save are excluded.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
                {(['from', 'to'] as const).map((side) => (
                    <label key={side} className="grid min-w-0 gap-1">
                        {side === 'from' ? 'From' : 'To'}
                        <select
                            className="w-full min-w-0 truncate rounded-md border border-line bg-bg p-2 text-text"
                            value={(side === 'from' ? from : to) ?? ''}
                            onChange={(e) => {
                                setChoice({ from, to, [side]: Number(e.target.value) });
                                setPath('');
                            }}
                        >
                            <option disabled value="">
                                Choose a saved version
                            </option>
                            {list.map((v) => (
                                <option value={v.number} key={v.number}>
                                    Version {v.number} · {name(v.branch)} · {v.message}
                                </option>
                            ))}
                        </select>
                    </label>
                ))}
            </div>
            {pages.hasNextPage && (
                <Button
                    variant="ghost"
                    size="sm"
                    disabled={pages.isFetching}
                    onClick={() => void pages.fetchNextPage()}
                >
                    Load earlier versions
                </Button>
            )}
            {error && <p role="alert">{error.message}</p>}
            {pages.isLoading || latest.isLoading || diff.isLoading ? (
                <p>Loading saved versions…</p>
            ) : (
                !error &&
                (!from || !to || from === to) && (
                    <p>
                        Choose two different saved versions. Save a version first if an experiment
                        is missing.
                    </p>
                )
            )}
            {result && (
                <>
                    <p className="rounded-md border border-line p-3">
                        {result.conflicts
                            ? result.conflicts +
                              ' potential merge conflicts. Review these in Merge.'
                            : result.uncertain
                              ? 'No complete shared starting point. Check the changes before merging.'
                              : 'No conflicts found between these saved versions. Merge checks current drafts and the build separately.'}
                    </p>
                    <section>
                        <h3 className="font-medium">Slides</h3>
                        {!result.changes.length && <p>No slide changes.</p>}
                        {result.changes.map((c) => (
                            <div className="mt-2" key={c.format}>
                                <b>{formats.find((f) => f.id === c.format)?.name ?? c.format}</b>
                                {from && to && (
                                    <div className="my-2 grid gap-3 sm:grid-cols-2">
                                        {[from, to].map((number) => (
                                            <VersionFigures
                                                key={number}
                                                project={project}
                                                version={number}
                                                format={c.format}
                                                expanded
                                            />
                                        ))}
                                    </div>
                                )}
                                <ul className="list-inside list-disc">
                                    {c.items.map((item, i) => (
                                        <li key={i}>{item}</li>
                                    ))}
                                </ul>
                            </div>
                        ))}
                    </section>
                    <section>
                        <h3 className="font-medium">Program settings</h3>
                        <p>
                            {result.settings
                                ? result.settings.join(', ') || 'No changes.'
                                : 'Settings were not recorded for both versions.'}
                        </p>
                    </section>
                    <section className="min-w-0">
                        <h3 className="font-medium">Code</h3>
                        {!result.files.length && <p>No file changes.</p>}
                        {result.files.map((file) => (
                            <div key={file.path} className="border-b border-line">
                                <button
                                    className="flex w-full justify-between gap-3 py-2 text-left"
                                    aria-expanded={path === file.path}
                                    onClick={() => setPath(file.path === path ? '' : file.path)}
                                >
                                    <span className="truncate font-mono">{file.path}</span>
                                    <span className="shrink-0">
                                        {file.added === null
                                            ? 'Binary'
                                            : '+' + file.added + ' −' + file.removed}
                                    </span>
                                </button>
                                {path === file.path &&
                                    (source.error ? (
                                        <p role="alert">{source.error.message}</p>
                                    ) : !source.data ? (
                                        <p>Loading file…</p>
                                    ) : source.data.before === null ||
                                      source.data.after === null ? (
                                        <p>Binary or too large to show.</p>
                                    ) : (
                                        <CodeDiff
                                            {...source.data}
                                            before={source.data.before}
                                            after={source.data.after}
                                            path={path}
                                            label={'Changes to ' + path}
                                        />
                                    ))}
                            </div>
                        ))}
                    </section>
                </>
            )}
        </div>
    );
}
