import { createFileRoute } from '@tanstack/react-router';

import { SettingsGroup } from '~/components/operations/Settings';
import { adminConfigQueryOptions } from '~/server/admin.queries';

export const Route = createFileRoute('/admin/settings/mail')({
    loader: ({ context }) =>
        context.queryClient.query({ ...adminConfigQueryOptions(), staleTime: 'static' }),
    component: () => <SettingsGroup group="mail" />,
    head: () => ({ meta: [{ title: 'Mail settings · Operations · Vizzy Studio' }] })
});
