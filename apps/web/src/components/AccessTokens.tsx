import { WarningIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
import { DateDisplay } from '@repo/ui/components/date-display';
import { Status } from '@repo/ui/components/status';
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow
} from '@repo/ui/components/table';

import type { NamedAccessToken } from '~/server/accessTokens.fns';

export const SCOPE_WORDS = { push: 'Push to branches', read: 'Read' } as const;

/** "17 Jan 2027": the day a token stops working. */
export function day(iso: string) {
    return new Date(iso).toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric'
    });
}

/**
 * A person's access tokens (P01): name with the masked end of the secret, project, scope, created,
 * last used and expiry, with Renew (the owner's list) and Revoke on each. The secret itself is never listed.
 */
export function AccessTokenTable({
    label,
    rows,
    fresh,
    onRevoke,
    onRenew
}: {
    label: string;
    rows: NamedAccessToken[];
    fresh?: string;
    onRevoke: (token: NamedAccessToken) => void;
    /** The owner's own list renews; an expired token is not renewed but replaced. */
    onRenew?: (token: NamedAccessToken) => void;
}) {
    return (
        <Table aria-label={label}>
            <TableHeader>
                <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>Project</TableHead>
                    <TableHead>Scope</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead>Last used</TableHead>
                    <TableHead>Expires</TableHead>
                    <TableHead>
                        <span className="sr-only">Actions</span>
                    </TableHead>
                </TableRow>
            </TableHeader>
            <TableBody>
                {rows.map((t) => (
                    <TableRow
                        key={t.id}
                        data-fresh={t.id === fresh || undefined}
                        className="data-fresh:[&>td:first-child]:shadow-[inset_2px_0_0_var(--accent)]"
                    >
                        <TableCell>
                            <span className="font-semibold">{t.name}</span>
                            <span className="ml-2 font-mono text-text-2">vzt_••••{t.last4}</span>
                        </TableCell>
                        <TableCell className="max-w-60 truncate">
                            {t.project
                                ? (t.projectName ?? 'A project that no longer exists')
                                : 'All you can edit'}
                        </TableCell>
                        <TableCell>{SCOPE_WORDS[t.scope]}</TableCell>
                        <TableCell>
                            <DateDisplay value={t.created} />
                        </TableCell>
                        <TableCell>
                            <DateDisplay value={t.lastUsed} fallback="Never" />
                        </TableCell>
                        <TableCell>
                            {t.expired ? (
                                <Status tone="warn" icon={WarningIcon}>
                                    Expired
                                </Status>
                            ) : (
                                day(t.expires)
                            )}
                        </TableCell>
                        <TableCell className="text-right whitespace-nowrap">
                            {onRenew && !t.expired ? (
                                <Button
                                    variant="ghost"
                                    aria-label={`Renew ${t.name}`}
                                    onClick={() => onRenew(t)}
                                >
                                    Renew
                                </Button>
                            ) : null}
                            <Button
                                variant="ghost"
                                aria-label={`Revoke ${t.name}`}
                                onClick={() => onRevoke(t)}
                            >
                                Revoke
                            </Button>
                        </TableCell>
                    </TableRow>
                ))}
            </TableBody>
        </Table>
    );
}
