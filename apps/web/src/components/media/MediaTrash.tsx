import { ArrowCounterClockwiseIcon, TrashIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
import { EmptyState } from '@repo/ui/components/feedback';
import { SkeletonRows } from '@repo/ui/components/skeleton';
import { cn } from '@repo/ui/lib/utils';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { bytes } from '~/components/operations/parts';
import { $removeAsset } from '~/server/projects.fns';
import { projectAssetsQueryOptions } from '~/server/projects.queries';
import type { TrashItem } from '~/server/trash';
import { $projectTrash, $restoreAsset } from '~/server/trash.fns';

/** What the toast says after Remove (AUT-61, the project-side Trash of D12). */
export const MOVED_TO_TRASH = 'Moved to Trash. Restore it from this project’s Trash.';

export const projectTrashQueryOptions = (projectId: string) =>
    queryOptions({
        queryKey: ['project-trash', projectId],
        queryFn: () => $projectTrash({ data: projectId })
    });

type File = { id: string; name: string };

/**
 * The one Remove and Restore for project media, on the Media page and in the editor's Media panel.
 * Remove moves a file to Trash at once, with Undo. The file stays on slides; only emptying Trash in
 * Operations deletes for good, and it keeps anything still in use.
 */
export function useMediaTrash(projectId: string, onRemoved?: (file: File) => void) {
    const queryClient = useQueryClient();
    const refresh = () => {
        void queryClient.invalidateQueries({
            queryKey: projectAssetsQueryOptions(projectId).queryKey
        });
        void queryClient.invalidateQueries({
            queryKey: projectTrashQueryOptions(projectId).queryKey
        });
    };
    const restore = useMutation({
        mutationFn: (file: File) => $restoreAsset({ data: file.id }),
        onSuccess: (_, file) => {
            refresh();
            toast.success(file.name + ' is back in Media');
        },
        onError: (e) => toast.error(e.message)
    });
    const remove = useMutation({
        mutationFn: (file: File) => $removeAsset({ data: { id: file.id } }),
        onSuccess: (_, file) => {
            refresh();
            onRemoved?.(file);
            toast.success(MOVED_TO_TRASH, {
                action: { label: 'Undo', onClick: () => restore.mutate(file) }
            });
        },
        onError: (e) => toast.error(e.message)
    });
    return { remove, restore };
}

/**
 * A project's Trash, for its owners and editors: removed files with Restore. Emptying Trash stays
 * in Operations, for operators and administrators.
 */
export function ProjectTrash({
    projectId,
    compact = false
}: {
    projectId: string;
    /** The editor's narrow Media panel. */
    compact?: boolean;
}) {
    const trash = useQuery(projectTrashQueryOptions(projectId));
    const { restore } = useMediaTrash(projectId);
    if (trash.isLoading) return <SkeletonRows rows={3} />;
    if (trash.error)
        return <p className="text-ui text-err">Trash couldn’t be loaded. {trash.error.message}</p>;
    const items = trash.data?.items ?? [];
    if (!items.length)
        return (
            <EmptyState
                bare={compact}
                icon={TrashIcon}
                title="Trash is empty"
                body="Files you remove appear here. An operator empties Trash."
            />
        );
    return (
        <section aria-label="Trash" className="flex flex-col gap-2">
            <p className="text-ui text-text-2">
                Removed files stay on slides until an operator empties Trash. Anything a release
                still uses is never deleted.
            </p>
            <ul className="flex flex-col divide-y divide-line rounded-box border border-line">
                {items.map((item: TrashItem) => (
                    <li
                        key={item.id}
                        className={cn(
                            'flex items-center gap-3 px-3 py-2',
                            compact && 'flex-wrap gap-1.5'
                        )}
                    >
                        <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium" title={item.name}>
                                {item.name}
                            </span>
                            <span className="block text-ui text-text-2">
                                Removed {new Date(item.deletedAt).toLocaleDateString()}
                                {item.deletedBy ? ' by ' + item.deletedBy : ''}
                                {item.size == null ? '' : ' · ' + bytes(item.size)}
                            </span>
                        </span>
                        <Button
                            variant="outline"
                            size={compact ? 'sm' : undefined}
                            aria-label={'Restore ' + item.name}
                            disabled={restore.isPending}
                            onClick={() => restore.mutate(item)}
                        >
                            <ArrowCounterClockwiseIcon aria-hidden /> Restore
                        </Button>
                    </li>
                ))}
            </ul>
        </section>
    );
}
