import { authMiddleware } from '@repo/auth/tanstack/middleware';
import { createServerFn } from '@tanstack/react-start';

import { PreferenceRequest } from '~/lib/accountPreferences';

import { changePreferences, readPreferences } from './accountPreferences';
import { collections } from './collections';

// Both read and write the signed-in person's own record: neither accepts an account.
export const $getPreferences = createServerFn({ method: 'GET' })
    .middleware([authMiddleware])
    .handler(({ context }) => readPreferences(collections.preferences, context.user.id));

export const $changePreferences = createServerFn({ method: 'POST' })
    .middleware([authMiddleware])
    .validator(PreferenceRequest)
    .handler(({ context, data }) => {
        if (data.owner !== context.user.id) throw Error('Account changed. Reload the page.');
        return changePreferences(
            collections.preferences,
            context.user.id,
            data.change,
            data.receipt
        );
    });
