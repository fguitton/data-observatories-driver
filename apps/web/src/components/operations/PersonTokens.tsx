import { KeyIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import {
    Dialog,
    DialogBody,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle
} from '@repo/ui/components/dialog';
import { EmptyState, ErrorNotice } from '@repo/ui/components/feedback';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';

import { AccessTokenTable } from '~/components/AccessTokens';
import {
    $adminListAccessTokens,
    $adminRevokeAccessToken,
    $adminRevokeAllAccessTokens,
    type NamedAccessToken
} from '~/server/accessTokens.fns';

/**
 * A person's access tokens, for administrators in People (PLT-26): see them and revoke one or all. Administrators
 * never see or make a secret.
 */
export function PersonTokens({
    person,
    open,
    onOpenChange
}: {
    person: { id: string; name?: string | null; email: string };
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const name = person.name || person.email;
    const queryKey = ['admin', 'tokens', person.id];
    const tokens = useQuery({
        queryKey,
        queryFn: () => $adminListAccessTokens({ data: { userId: person.id } }),
        enabled: open
    });
    const queryClient = useQueryClient();
    const [revoking, setRevoking] = useState<NamedAccessToken | 'all' | null>(null);
    const revoke = useMutation({
        mutationFn: async (target: NamedAccessToken | 'all') => {
            if (target === 'all')
                await $adminRevokeAllAccessTokens({ data: { userId: person.id } });
            else await $adminRevokeAccessToken({ data: { userId: person.id, id: target.id } });
        },
        onSuccess: (_, target) => {
            toast.success(
                target === 'all' ? `All of ${name}’s tokens revoked` : `${target.name} revoked`,
                { description: 'Git no longer accepts it.' }
            );
            setRevoking(null);
        },
        onError: (e: Error) => toast.error(e.message),
        onSettled: () => queryClient.invalidateQueries({ queryKey })
    });
    const rows = tokens.data ?? [];
    return (
        <>
            <Dialog open={open} onOpenChange={onOpenChange}>
                <DialogContent size="lg">
                    <DialogHeader>
                        <DialogTitle>{name}’s access tokens</DialogTitle>
                    </DialogHeader>
                    <DialogBody className="flex flex-col gap-4">
                        <DialogDescription>
                            Revoking a token stops Git accepting it at once. Revoking is recorded in
                            Activity.
                        </DialogDescription>
                        {tokens.isError ? (
                            <ErrorNotice
                                title="Their tokens could not be loaded"
                                body={tokens.error.message}
                                onRetry={() => void tokens.refetch()}
                            />
                        ) : !tokens.data ? (
                            <p className="text-text-2">Loading their tokens…</p>
                        ) : rows.length ? (
                            <AccessTokenTable
                                label={`${name}’s access tokens`}
                                rows={rows}
                                onRevoke={setRevoking}
                            />
                        ) : (
                            <EmptyState bare icon={KeyIcon} title="No access tokens" />
                        )}
                    </DialogBody>
                    <DialogFooter>
                        {rows.length ? (
                            <Button variant="destructive" onClick={() => setRevoking('all')}>
                                Revoke all
                            </Button>
                        ) : null}
                        <DialogClose render={<Button variant="outline">Close</Button>} />
                    </DialogFooter>
                </DialogContent>
            </Dialog>
            <ConfirmDialog
                open={!!revoking}
                onOpenChange={(next) => !next && setRevoking(null)}
                title={
                    revoking === 'all'
                        ? `Revoke all of ${name}’s tokens?`
                        : `Revoke ${revoking?.name ?? 'this token'}?`
                }
                description="Git stops accepting it at once. They cannot undo this, but can make a new token."
                confirmLabel={revoking === 'all' ? 'Revoke all' : 'Revoke'}
                pendingLabel="Revoking…"
                danger
                pending={revoke.isPending}
                onConfirm={() => revoking && revoke.mutate(revoking)}
            />
        </>
    );
}
