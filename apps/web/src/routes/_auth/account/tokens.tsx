import { CheckIcon, CopyIcon, KeyIcon, LockIcon, PlusIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import {
    Dialog,
    DialogBody,
    DialogClose,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle
} from '@repo/ui/components/dialog';
import { EmptyState, ErrorNotice } from '@repo/ui/components/feedback';
import { Field, fieldDescription } from '@repo/ui/components/field';
import { Input } from '@repo/ui/components/input';
import { PageHead } from '@repo/ui/components/page-head';
import { RadioGroup, RadioGroupItem } from '@repo/ui/components/radio-group';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue
} from '@repo/ui/components/select';
import { SideRail, SideRailItem } from '@repo/ui/components/side-rail';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { toast } from 'sonner';

import { AccessTokenTable, day } from '~/components/AccessTokens';
import { canEditIn } from '~/lib/projectRole';
import { DEFAULT_TOKEN_LIFETIME, TOKEN_NAME_MAX, type TokenScope } from '~/server/accessTokens';
import {
    $createAccessToken,
    $listMyAccessTokens,
    $renewMyAccessToken,
    $revokeMyAccessToken,
    type NamedAccessToken
} from '~/server/accessTokens.fns';
import { projectsQueryOptions } from '~/server/projects.queries';

export const Route = createFileRoute('/_auth/account/tokens')({
    component: AccessTokens,
    head: () => ({ meta: [{ title: 'Access tokens · Vizzy Studio' }] })
});

const tokensQuery = { queryKey: ['account', 'tokens'], queryFn: () => $listMyAccessTokens() };

/** P01 Access tokens (PLT-26): the person's own Git tokens, made, listed, renewed and revoked. */
function AccessTokens() {
    const tokens = useQuery(tokensQuery);
    const [creating, setCreating] = useState(false);
    const [made, setMade] = useState<{ token: string; row: NamedAccessToken } | null>(null);
    const [revoking, setRevoking] = useState<NamedAccessToken | null>(null);
    const [renewing, setRenewing] = useState<NamedAccessToken | null>(null);
    const queryClient = useQueryClient();
    const revoke = useMutation({
        mutationFn: (id: string) => $revokeMyAccessToken({ data: { id } }),
        onSuccess: (_, id) => {
            toast.success(`${revoking?.name ?? 'The token'} revoked`, {
                description: 'Git no longer accepts it.'
            });
            if (made?.row.id === id) setMade(null);
            setRevoking(null);
        },
        onError: (e: Error) => toast.error(e.message),
        onSettled: () => queryClient.invalidateQueries({ queryKey: tokensQuery.queryKey })
    });
    const rows = tokens.data?.tokens ?? [];
    const maxDays = tokens.data?.maxDays ?? DEFAULT_TOKEN_LIFETIME;
    const newButton = (primary: boolean) => (
        <Button variant={primary ? 'default' : 'outline'} onClick={() => setCreating(true)}>
            <PlusIcon />
            New token
        </Button>
    );
    return (
        <div className="flex h-full min-h-0 max-md:flex-col">
            <SideRail label="Account">
                <SideRailItem
                    icon={KeyIcon}
                    label="Access tokens"
                    aria-current="page"
                    render={<Link to="/account/tokens" />}
                />
            </SideRail>
            <main className="min-h-0 min-w-0 flex-1 overflow-y-auto">
                <div className="mx-auto flex w-full max-w-[1392px] flex-col gap-6 px-10 pt-8 pb-12 max-lg:px-6 max-sm:px-4">
                    <PageHead
                        title="Access tokens"
                        description="For your own Git client: clone, fetch and push to branches."
                        actions={rows.length ? newButton(!made) : null}
                    />
                    <p className="-mt-2 flex items-center gap-2 text-text-2">
                        <LockIcon className="size-4 shrink-0" aria-hidden />
                        Use your email as the Git username and a token as the password. No token can
                        publish or force-push. A person publishes in Studio.
                    </p>
                    {made ? <Shown made={made} onDone={() => setMade(null)} /> : null}
                    {tokens.isError ? (
                        <ErrorNotice
                            title="Your tokens could not be loaded"
                            body={tokens.error.message}
                            onRetry={() => void tokens.refetch()}
                        />
                    ) : !tokens.data ? (
                        <p className="text-text-2">Loading your tokens…</p>
                    ) : rows.length ? (
                        <AccessTokenTable
                            label="Your access tokens"
                            rows={rows}
                            fresh={made?.row.id}
                            onRevoke={setRevoking}
                            onRenew={setRenewing}
                        />
                    ) : (
                        <EmptyState
                            icon={KeyIcon}
                            title="No access tokens"
                            body="Create one to push to a project from your own computer."
                            action={newButton(true)}
                        />
                    )}
                </div>
            </main>
            <NewToken
                maxDays={maxDays}
                open={creating}
                onOpenChange={setCreating}
                onMade={(result) => {
                    setMade(result);
                    setCreating(false);
                    void queryClient.invalidateQueries({ queryKey: tokensQuery.queryKey });
                }}
            />
            {renewing ? (
                <RenewToken
                    token={renewing}
                    maxDays={maxDays}
                    onClose={() => setRenewing(null)}
                    onRenewed={() =>
                        void queryClient.invalidateQueries({ queryKey: tokensQuery.queryKey })
                    }
                />
            ) : null}
            <ConfirmDialog
                open={!!revoking}
                onOpenChange={(open) => !open && setRevoking(null)}
                title={`Revoke ${revoking?.name ?? 'this token'}?`}
                description="Git stops accepting it at once. You cannot undo this."
                confirmLabel="Revoke"
                pendingLabel="Revoking…"
                danger
                pending={revoke.isPending}
                onConfirm={() => revoking && revoke.mutate(revoking.id)}
            />
        </div>
    );
}

/** The new token, shown once to copy. */
function Shown({
    made,
    onDone
}: {
    made: { token: string; row: NamedAccessToken };
    onDone: () => void;
}) {
    async function copy() {
        try {
            await navigator.clipboard.writeText(made.token);
            toast.success('Token copied');
        } catch {
            toast.error('Select the token and copy it manually.');
        }
    }
    return (
        <section
            aria-labelledby="token-ready"
            className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3.5 gap-y-1.5 rounded-box border border-line-2 px-5 py-4.5"
        >
            <CheckIcon className="size-4.5 self-start text-ok" aria-hidden />
            <div>
                <h2 id="token-ready" className="font-semibold">
                    {made.row.name} is ready
                </h2>
                <p className="text-text-2">
                    Copy the token now. It is not shown again. It works until{' '}
                    {day(made.row.expires)}.
                </p>
            </div>
            <Button variant="ghost" onClick={onDone}>
                Done
            </Button>
            <div className="col-start-2 mt-2 flex gap-2">
                <Input
                    readOnly
                    aria-label="New token"
                    value={made.token}
                    spellCheck={false}
                    autoComplete="off"
                    onFocus={(e) => e.target.select()}
                    className="min-w-0 flex-1 font-mono"
                />
                <Button onClick={() => void copy()}>
                    <CopyIcon />
                    Copy
                </Button>
            </div>
        </section>
    );
}

const ALL = 'all';

/** New token (P01): a name for the computer, the project, the scope and how long it lasts. */
function NewToken({
    maxDays,
    open,
    onOpenChange,
    onMade
}: {
    maxDays: number;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onMade: (made: { token: string; row: NamedAccessToken }) => void;
}) {
    const labelId = useId();
    const [name, setName] = useState('');
    const [project, setProject] = useState(ALL);
    const [scope, setScope] = useState<TokenScope>('push');
    const [days, setDays] = useState(String(Math.min(DEFAULT_TOKEN_LIFETIME, maxDays)));
    const [error, setError] = useState('');
    const [refused, setRefused] = useState('');
    const { user } = Route.useRouteContext();
    const projects = useQuery({ ...projectsQueryOptions(), enabled: open });
    const choices = [
        { value: ALL, label: 'All projects you can edit' },
        ...(projects.data ?? [])
            .filter((p) => canEditIn(p, user))
            .map((p) => ({ value: p.id, label: p.name }))
    ];
    const create = useMutation({
        mutationFn: () =>
            $createAccessToken({
                data: {
                    name,
                    project: project === ALL ? null : project,
                    scope,
                    days: Number(days)
                }
            }),
        onSuccess: (result) => {
            setName('');
            setProject(ALL);
            setScope('push');
            setDays(String(Math.min(DEFAULT_TOKEN_LIFETIME, maxDays)));
            setError('');
            setRefused('');
            onMade(result);
        },
        onError: (e: Error) => setRefused(e.message)
    });
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent>
                <form
                    noValidate
                    onSubmit={(event) => {
                        event.preventDefault();
                        if (!name.trim())
                            setError('Name the token, for example after the computer.');
                        else create.mutate();
                    }}
                >
                    <DialogHeader>
                        <DialogTitle>New access token</DialogTitle>
                    </DialogHeader>
                    <DialogBody className="flex flex-col gap-4.5">
                        <Field
                            id="token-name"
                            label="Name"
                            help="Name the computer, for example “Lab workstation”."
                            error={error}
                        >
                            <Input
                                id="token-name"
                                value={name}
                                maxLength={TOKEN_NAME_MAX}
                                autoComplete="off"
                                aria-invalid={!!error}
                                aria-describedby={fieldDescription('token-name')}
                                onChange={(e) => setName(e.target.value)}
                            />
                        </Field>
                        <Field id="token-project" label="Project">
                            <Select
                                items={choices}
                                value={project}
                                onValueChange={(value) => setProject(String(value))}
                            >
                                <SelectTrigger id="token-project" className="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {choices.map((c) => (
                                        <SelectItem key={c.value} value={c.value}>
                                            {c.label}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </Field>
                        <fieldset className="flex flex-col gap-2">
                            <legend id="token-scope" className="mb-1.5 font-medium">
                                Scope
                            </legend>
                            <RadioGroup
                                aria-labelledby="token-scope"
                                value={scope}
                                onValueChange={(value) => setScope(value as TokenScope)}
                            >
                                <label
                                    htmlFor={labelId + '-push'}
                                    className="flex items-start gap-3"
                                >
                                    <RadioGroupItem
                                        id={labelId + '-push'}
                                        value="push"
                                        className="mt-0.5"
                                    />
                                    <span>
                                        <span className="block font-medium">Push to branches</span>
                                        <span className="block text-text-2">
                                            Clone, fetch and push.
                                        </span>
                                    </span>
                                </label>
                                <label
                                    htmlFor={labelId + '-read'}
                                    className="flex items-start gap-3"
                                >
                                    <RadioGroupItem
                                        id={labelId + '-read'}
                                        value="read"
                                        className="mt-0.5"
                                    />
                                    <span>
                                        <span className="block font-medium">Read</span>
                                        <span className="block text-text-2">
                                            Clone and fetch only.
                                        </span>
                                    </span>
                                </label>
                            </RadioGroup>
                        </fieldset>
                        <DaysField
                            id="token-expiry"
                            label="Expires after, in days"
                            value={days}
                            onChange={setDays}
                            maxDays={maxDays}
                        />
                        {refused ? (
                            <p role="alert" className="font-medium text-err">
                                {refused}
                            </p>
                        ) : null}
                    </DialogBody>
                    <DialogFooter>
                        <DialogClose
                            render={
                                <Button type="button" variant="outline">
                                    Cancel
                                </Button>
                            }
                        />
                        <Button type="submit" disabled={create.isPending}>
                            {create.isPending ? 'Creating…' : 'Create token'}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

/** A number of days, from 1 to the maximum administrators set. */
function DaysField({
    id,
    label,
    value,
    onChange,
    maxDays
}: {
    id: string;
    label: string;
    value: string;
    onChange: (value: string) => void;
    maxDays: number;
}) {
    return (
        <Field id={id} label={label} help={`Up to ${maxDays} days, set by administrators.`}>
            <Input
                id={id}
                type="number"
                inputMode="numeric"
                min={1}
                max={maxDays}
                step={1}
                value={value}
                aria-describedby={fieldDescription(id)}
                onChange={(e) => onChange(e.target.value)}
                className="w-32 font-mono"
            />
        </Field>
    );
}

/**
 * Renew (PLT-27): the same token lasts longer, so nothing changes on the computer. The new expiry
 * is never more than the maximum from today.
 */
function RenewToken({
    token,
    maxDays,
    onClose,
    onRenewed
}: {
    token: NamedAccessToken;
    maxDays: number;
    onClose: () => void;
    onRenewed: () => void;
}) {
    const [days, setDays] = useState(String(Math.min(DEFAULT_TOKEN_LIFETIME, maxDays)));
    const [refused, setRefused] = useState('');
    const renew = useMutation({
        mutationFn: () => $renewMyAccessToken({ data: { id: token.id, days: Number(days) } }),
        onSuccess: (row) => {
            toast.success(`Renewed until ${day(row.expires)}`, {
                description: 'The token stays the same. Nothing to change on your computer.'
            });
            onRenewed();
            onClose();
        },
        onError: (e: Error) => setRefused(e.message)
    });
    return (
        <Dialog open onOpenChange={(open) => !open && onClose()}>
            <DialogContent size="sm">
                <form
                    noValidate
                    onSubmit={(event) => {
                        event.preventDefault();
                        renew.mutate();
                    }}
                >
                    <DialogHeader>
                        <DialogTitle>Renew {token.name}</DialogTitle>
                    </DialogHeader>
                    <DialogBody className="flex flex-col gap-4">
                        <p className="text-text-2">
                            It now works until {day(token.expires)}. Renewing adds days to that, up
                            to {maxDays} days from today.
                        </p>
                        <DaysField
                            id="token-renew"
                            label="Add days"
                            value={days}
                            onChange={setDays}
                            maxDays={maxDays}
                        />
                        {refused ? (
                            <p role="alert" className="font-medium text-err">
                                {refused}
                            </p>
                        ) : null}
                    </DialogBody>
                    <DialogFooter>
                        <DialogClose
                            render={
                                <Button type="button" variant="outline">
                                    Cancel
                                </Button>
                            }
                        />
                        <Button type="submit" disabled={renew.isPending}>
                            {renew.isPending ? 'Renewing…' : 'Renew'}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
