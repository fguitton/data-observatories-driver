import { ArrowCounterClockwiseIcon, TrashIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { PageHead } from '@repo/ui/components/page-head';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { toast } from 'sonner';

import { EmptyList } from '~/components/library/AdminFeedback';
import { RequestStatus, bytes, dateTime } from '~/components/operations/parts';
import { emptiedText, files } from '~/components/operations/trash';
import { ResourceTable } from '~/components/ResourceTable';
import type { TrashItem } from '~/server/trash';
import { $emptyTrash, $restoreAsset, $trash } from '~/server/trash.fns';

const trashQuery = { queryKey: ['operations', 'trash'], queryFn: () => $trash() };

export const Route = createFileRoute('/admin/trash')({
    loader: ({ context: { queryClient } }) => queryClient.query(trashQuery),
    component: Trash,
    head: () => ({ meta: [{ title: 'Trash · Operations · Vizzy Studio' }] })
});

/**
 * Trash (PLT-62, AUT-61): media removed from projects or shared media (decision 115) stays here, restorable, until an operator
 * empties it by hand (decisions 14 and 31). Nothing a release still uses is ever deleted.
 */
function Trash() {
    const trash = useQuery(trashQuery);
    const [confirm, setConfirm] = useState(false);
    const restore = useMutation({
        mutationFn: (item: TrashItem) => $restoreAsset({ data: item.id }),
        onSuccess: (_, item) => {
            void trash.refetch();
            toast.success(
                item.name +
                    ' is back in ' +
                    (item.shared ? 'shared media' : (item.projectName ?? 'its project'))
            );
        },
        onError: (e) => toast.error(e.message)
    });
    const empty = useMutation({
        mutationFn: (count: number) => $emptyTrash({ data: { count } }),
        onSuccess: (result) => {
            setConfirm(false);
            void trash.refetch();
            toast.success(emptiedText(result));
        },
        onError: (e) => {
            setConfirm(false);
            void trash.refetch();
            toast.error(e.message);
        }
    });
    const count = trash.data?.count ?? 0;
    return (
        <>
            <PageHead
                title="Trash"
                description="Media removed from projects or shared media. Owners and editors can undo a removal from their project; you can restore any file. Nothing here is deleted until you empty Trash, and files a release still uses are never deleted."
                actions={
                    <Button
                        variant="outline"
                        disabled={!count || empty.isPending}
                        onClick={() => setConfirm(true)}
                    >
                        <TrashIcon aria-hidden /> Empty Trash
                    </Button>
                }
            />
            <RequestStatus
                error={trash.error}
                loading={trash.isLoading}
                retry={() => void trash.refetch()}
            />
            {trash.data && (
                <>
                    <p className="mb-3 text-ui text-text-2">
                        {count > trash.data.items.length
                            ? `Showing the ${trash.data.items.length} most recently removed of ${files(count)}.`
                            : files(count) + ' in Trash.'}
                    </p>
                    <ResourceTable<TrashItem>
                        data={trash.data.items}
                        getId={(item) => item.id}
                        empty={
                            <EmptyList title="Trash is empty">
                                Media removed from a project or shared media appears here.
                            </EmptyList>
                        }
                        columns={[
                            {
                                header: 'File',
                                cell: ({ row: { original: item } }) => (
                                    <span className="font-medium" title={item.name}>
                                        {item.name}
                                    </span>
                                )
                            },
                            {
                                header: 'From',
                                cell: ({ row: { original: item } }) =>
                                    item.shared ? (
                                        <Link to="/admin/shared-media">Shared media</Link>
                                    ) : item.projectName ? (
                                        <Link
                                            to="/quarry/projects/$projectId/media"
                                            params={{ projectId: item.projectId }}
                                        >
                                            {item.projectName}
                                        </Link>
                                    ) : (
                                        '—'
                                    )
                            },
                            {
                                header: 'Removed',
                                cell: ({ row: { original: item } }) =>
                                    dateTime(item.deletedAt) +
                                    (item.deletedBy ? ' by ' + item.deletedBy : '')
                            },
                            {
                                header: 'Size',
                                cell: ({ row: { original: item } }) =>
                                    item.size == null ? '—' : bytes(item.size)
                            },
                            {
                                id: 'restore',
                                header: '',
                                cell: ({ row: { original: item } }) => (
                                    <Button
                                        variant="outline"
                                        aria-label={'Restore ' + item.name}
                                        disabled={restore.isPending}
                                        onClick={() => restore.mutate(item)}
                                    >
                                        <ArrowCounterClockwiseIcon aria-hidden /> Restore
                                    </Button>
                                )
                            }
                        ]}
                    />
                </>
            )}
            <ConfirmDialog
                open={confirm}
                onOpenChange={(open) => !open && !empty.isPending && setConfirm(false)}
                title={'Delete ' + files(count) + ' for good?'}
                description="They can’t be restored afterwards. Files a release, slide or other media still uses stay in Trash."
                confirmLabel={'Delete ' + files(count)}
                pendingLabel="Deleting…"
                pending={empty.isPending}
                danger
                onConfirm={() => empty.mutate(count)}
            />
        </>
    );
}
