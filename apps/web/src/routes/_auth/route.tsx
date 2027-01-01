import { authQueryOptions, loadUserWithRevalidation } from '@repo/auth/tanstack/queries';
import { createFileRoute, Outlet, redirect } from '@tanstack/react-router';

import { $finalizeFirstAdminForCurrentUser } from '~/server/bootstrap.fns';

export const Route = createFileRoute('/_auth')({
    beforeLoad: async ({ context, location }) => {
        let user = await loadUserWithRevalidation(context.queryClient);
        if (!user) {
            throw redirect({ to: '/login', search: { redirect: location.href } });
        }

        const promotion = await $finalizeFirstAdminForCurrentUser();
        if (promotion.promoted) {
            await context.queryClient.invalidateQueries({ queryKey: authQueryOptions().queryKey });
            user = await context.queryClient.query(authQueryOptions());
        }

        // return context for use in child routes & loaders
        return { user };
    },
    component: Outlet,
    head: () => ({
        meta: [{ title: 'Vizzy Studio' }]
    })
});
