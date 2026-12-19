import { MagnifyingGlassIcon, SealCheckIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
import { Input } from '@repo/ui/components/input';
import { PageHead } from '@repo/ui/components/page-head';
import { Status } from '@repo/ui/components/status';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { toast } from 'sonner';

import { EmptyList } from '~/components/library/AdminFeedback';
import { AddPerson } from '~/components/operations/AddPerson';
import { roleName } from '~/components/operations/roles';
import {
    $adminSetUserTrustedPublisher,
    $operatorFindPeople,
    $operatorTrustedPublishers
} from '~/server/admin.fns';
import { PEOPLE_QUERY_MIN, PEOPLE_RESULT_LIMIT, type PersonForGrant } from '~/server/people';

export const Route = createFileRoute('/admin/publishers')({
    component: TrustedPublishers,
    head: () => ({ meta: [{ title: 'Trusted publishers · Operations · Vizzy Studio' }] })
});

const peopleQuery = (term: string) => ({
    queryKey: ['operations', 'people', term],
    queryFn: () => $operatorFindPeople({ data: { query: term } })
});
const trustedQuery = {
    queryKey: ['operations', 'people', 'trusted'],
    queryFn: () => $operatorTrustedPublishers()
};

/**
 * Trusted publishers (decision 97): operators find a person by name or email and grant or revoke
 * the grant here. People, with roles and suspensions, stays administrators only (decision 7), so
 * operators add someone who is not on an allowed domain here as well (decision 111).
 */
function TrustedPublishers() {
    const [draft, setDraft] = useState('');
    const [term, setTerm] = useState('');
    const people = useQuery({ ...peopleQuery(term), enabled: term.length >= PEOPLE_QUERY_MIN });
    const tooShort = draft.trim().length < PEOPLE_QUERY_MIN;
    const trusted = useQuery(trustedQuery);
    return (
        <>
            <PageHead
                title="Trusted publishers"
                description="Users on this list can publish the projects they own or edit, without changing their role."
                actions={<AddPerson />}
            />
            <section aria-labelledby="trusted-now" className="flex max-w-3xl flex-col gap-2">
                <h2 id="trusted-now" className="text-body font-semibold">
                    Current trusted publishers
                    {trusted.data ? (
                        <span className="ml-2 font-normal text-text-2">{trusted.data.length}</span>
                    ) : null}
                </h2>
                {trusted.isError ? (
                    <p role="alert" className="text-err">
                        Could not load the list: {trusted.error.message}
                    </p>
                ) : !trusted.data ? (
                    <p className="text-text-2">Loading the list…</p>
                ) : trusted.data.length ? (
                    <ul
                        aria-label="Current trusted publishers"
                        className="flex flex-col divide-y divide-line border-y border-line"
                    >
                        {trusted.data.map((person) => (
                            <PersonRow key={person.id} person={person} />
                        ))}
                    </ul>
                ) : (
                    <p className="text-text-2">No one yet. Find a person below to add them.</p>
                )}
            </section>
            <h2 className="text-body font-semibold">Find a person</h2>
            <form
                aria-label="Find a person"
                className="flex max-w-xl gap-2"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (!tooShort) setTerm(draft.trim());
                }}
            >
                <Input
                    aria-label="Find a person by name or email"
                    placeholder="Name or email"
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                />
                <Button type="submit" disabled={tooShort}>
                    <MagnifyingGlassIcon />
                    Find
                </Button>
            </form>
            {term.length < PEOPLE_QUERY_MIN ? (
                <p className="text-text-2">
                    Type at least {PEOPLE_QUERY_MIN} letters of a name or email address.
                </p>
            ) : people.isError ? (
                <p role="alert" className="text-err">
                    Could not search: {people.error.message}
                </p>
            ) : !people.data ? (
                <p className="text-text-2">Searching…</p>
            ) : people.data.length ? (
                <>
                    <ul
                        aria-label="People found"
                        className="flex max-w-3xl flex-col divide-y divide-line border-y border-line"
                    >
                        {people.data.map((person) => (
                            <PersonRow key={person.id} person={person} />
                        ))}
                    </ul>
                    {people.data.length === PEOPLE_RESULT_LIMIT ? (
                        <p className="text-text-2">
                            The first {PEOPLE_RESULT_LIMIT} shown. Type more to narrow it down.
                        </p>
                    ) : null}
                </>
            ) : (
                <EmptyList title="No one matches" reset={() => (setDraft(''), setTerm(''))}>
                    Try part of a name or email address.
                </EmptyList>
            )}
        </>
    );
}

function PersonRow({ person }: { person: PersonForGrant }) {
    const queryClient = useQueryClient();
    const name = person.name || person.email.split('@')[0];
    const trusted = person.trustedPublisher;
    const grant = useMutation({
        mutationFn: (trustedPublisher: boolean) =>
            $adminSetUserTrustedPublisher({ data: { userId: person.id, trustedPublisher } }),
        onSuccess: (_, trustedPublisher) => {
            toast.success(
                trustedPublisher
                    ? `${name} is a trusted publisher`
                    : `${name} is no longer a trusted publisher`
            );
            // The search results and the list of trusted publishers both change.
            void queryClient.invalidateQueries({ queryKey: ['operations', 'people'] });
            void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
        },
        onError: (error) =>
            toast.error('Could not change the grant', { description: error.message })
    });
    return (
        <li aria-label={name} className="flex flex-wrap items-center gap-x-6 gap-y-2 py-3">
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="font-medium">{name}</span>
                <span className="truncate font-mono text-text-2">{person.email}</span>
            </span>
            <span className="w-28 text-text-2">{roleName(person.role)}</span>
            <span className="w-40">
                {trusted ? (
                    <Status tone="ok" icon={SealCheckIcon}>
                        Trusted publisher
                    </Status>
                ) : (
                    <span className="text-text-2">Not a trusted publisher</span>
                )}
            </span>
            <Button
                variant="outline"
                disabled={grant.isPending}
                aria-label={trusted ? `Revoke ${name}’s grant` : `Make ${name} a trusted publisher`}
                onClick={() => grant.mutate(!trusted)}
            >
                {trusted ? 'Remove' : 'Add to trusted publishers'}
            </Button>
        </li>
    );
}
