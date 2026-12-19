import { createFileRoute } from '@tanstack/react-router';

import { SettingsGroup } from '~/components/operations/Settings';
import { adminConfigQueryOptions } from '~/server/admin.queries';

export const Route = createFileRoute('/admin/settings/sign-in')({
    loader: ({ context: { queryClient } }) =>
        queryClient.query({ ...adminConfigQueryOptions(), staleTime: 'static' }),
    component: () => <SettingsGroup group="signIn" />,
    head: () => ({ meta: [{ title: 'Sign-in settings · Operations · Vizzy Studio' }] })
});
