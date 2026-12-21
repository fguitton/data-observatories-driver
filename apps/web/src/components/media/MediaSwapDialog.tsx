import { Button } from '@repo/ui/components/button';
import {
    Dialog,
    DialogContent,
    DialogBody,
    DialogHeader,
    DialogTitle,
    DialogFooter
} from '@repo/ui/components/dialog';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';

import { bytes as formatBytes } from '~/components/operations/parts';
import { mediaKind, pendingUpload, type Upload } from '~/lib/mediaSwap';
import { $reviewMedia, $replaceInDrafts } from '~/server/mediaSwap.fns';

function recorded({ bytes, count, unknown }: { bytes: number; count: number; unknown: number }) {
    return (
        count +
        (count === 1 ? ' file · ' : ' files · ') +
        formatBytes(bytes) +
        (unknown ? ' (' + unknown + ' missing sizes)' : '')
    );
}
export function MediaSwapDialog({
    asset,
    assets,
    close,
    refresh
}: {
    asset: Upload;
    assets: Upload[];
    close: () => void;
    refresh: () => void;
}) {
    const [selected, select] = useState('');
    const query = useQuery({
        queryKey: ['media-usage', asset.id],
        queryFn: () => $reviewMedia({ data: { id: asset.id } }),
        retry: false,
        gcTime: 0,
        refetchOnWindowFocus: false
    });
    const info = query.data;
    const candidates = assets.filter(
        (a) =>
            a.id !== asset.id &&
            mediaKind(a) === mediaKind(asset) &&
            !!a.public === !!asset.public &&
            (a.public || a.projectId === asset.projectId)
    );
    const target = candidates.find((a) => a.id === selected);
    const problem = (file: Upload) =>
        pendingUpload(file) ??
        (info?.links.length && !file.mediaIndex ? 'Preparing for Code' : null);
    const pending = target && problem(target);
    const change = useMutation({
        mutationFn: ({ review, target }: { review: string; target: string }) =>
            $replaceInDrafts({ data: { id: asset.id, review, target } }),
        onSuccess: ({ notified }) => {
            if (!notified)
                toast.warning(
                    'Drafts changed. Reload open editors and previews to see the new file.'
                );
            else toast.success('Replaced in drafts. Saved versions and releases are unchanged.');
            refresh();
            close();
        }
    });
    const busy = change.isPending;
    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open && !busy) close();
            }}
        >
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Usage and replacement</DialogTitle>
                </DialogHeader>
                <DialogBody className="flex max-h-[60dvh] flex-col gap-4 overflow-y-auto text-sm">
                    <p className="break-words">
                        <strong>{asset.name}</strong> · {pendingUpload(asset) ?? 'Ready'}
                    </p>
                    {query.isPending && <output>Checking usage…</output>}
                    {query.isError && <p role="alert">{query.error.message}</p>}
                    {info && (
                        <>
                            <div>
                                <strong>
                                    Drafts in {info.projects}{' '}
                                    {info.projects === 1 ? 'project' : 'projects'}
                                </strong>
                                <ul className="mt-2 flex flex-col gap-2">
                                    {info.usage.map((row) => (
                                        <li key={row.head} className="break-words">
                                            {row.name} · {row.branch || 'Main'} · {row.format}
                                            <div className="text-text-2">
                                                {row.slides.join(', ')} · {row.uses}{' '}
                                                {row.uses === 1 ? 'layer' : 'layers'}
                                            </div>
                                        </li>
                                    ))}
                                    {info.links.map((link) => (
                                        <li key={link.branch + ':' + link.key}>
                                            {link.branch || 'Main'} · {link.key}
                                        </li>
                                    ))}
                                </ul>
                                {!info.projects && (
                                    <p>No matching draft layers or library links.</p>
                                )}
                                <p className="mt-2 text-text-2">
                                    Saved slides stay pinned ({info.saved} snapshots,{' '}
                                    {info.released} released). Archived or inactive drafts skipped (
                                    {info.archived}). Code and custom URLs are outside this check.
                                </p>
                            </div>
                            {info.locked > 0 ? (
                                <p role="alert">
                                    Unlock {info.locked} affected layers to replace this file.
                                </p>
                            ) : (
                                info.projects > 0 && (
                                    <div>
                                        <label className="flex flex-col gap-2 font-medium">
                                            Replace in all listed drafts with
                                            <select
                                                className="w-full rounded-md border bg-bg p-2 font-normal"
                                                disabled={busy}
                                                value={selected}
                                                onChange={(e) => {
                                                    select(e.target.value);
                                                    change.reset();
                                                }}
                                            >
                                                <option value="">
                                                    Choose another {mediaKind(asset)}
                                                </option>
                                                {candidates.map((a) => (
                                                    <option
                                                        key={a.id}
                                                        value={a.id}
                                                        disabled={!!problem(a)}
                                                    >
                                                        {a.folder ? a.folder + '/' : ''}
                                                        {a.name} · {problem(a) ?? 'Ready'} ·{' '}
                                                        {a.id.slice(-6)}
                                                    </option>
                                                ))}
                                            </select>
                                        </label>
                                        <p className="mt-2 text-text-2">
                                            {pending ||
                                                (!candidates.length
                                                    ? 'Upload another file of the same type in this library first.'
                                                    : 'The original stays in the library. Open editors and live draft previews will receive the changes.')}
                                        </p>
                                    </div>
                                )
                            )}
                            <details className="text-text-2">
                                <summary className="cursor-pointer">
                                    {asset.public ? 'Shared' : 'Project'} library storage
                                </summary>
                                <p>Available · {recorded(info.storage.available)}</p>
                                <p>Trash · {recorded(info.storage.trash)}</p>
                                <p>
                                    Recorded upload sizes, counted once per file. Excludes hidden
                                    files, extra renditions and storage replicas.
                                </p>
                            </details>
                        </>
                    )}
                    {change.isError && <p role="alert">{change.error.message}</p>}
                    {(change.isError || query.isError) && (
                        <Button
                            variant="outline"
                            disabled={query.isFetching}
                            onClick={() => {
                                change.reset();
                                select('');
                                refresh();
                                void query.refetch();
                            }}
                        >
                            Review again
                        </Button>
                    )}
                </DialogBody>
                <DialogFooter>
                    <Button variant="outline" disabled={busy} onClick={close}>
                        Cancel
                    </Button>
                    <Button
                        disabled={
                            busy ||
                            !info?.projects ||
                            !!info.locked ||
                            !target ||
                            !!pending ||
                            query.isFetching ||
                            change.isError ||
                            query.isError
                        }
                        onClick={() => {
                            if (info && target)
                                change.mutate({ review: info.review, target: target.id });
                        }}
                    >
                        {busy ? 'Replacing…' : 'Replace in drafts'}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
