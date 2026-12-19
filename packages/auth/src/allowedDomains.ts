import { maySignIn } from '@repo/db/collections';
import { NOT_ADDED } from '@repo/db/sign-in';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';

/** The two steps of signing in by email code: asking for a code, and signing in with it. */
const SIGN_IN_PATHS = new Set(['/email-otp/send-verification-otp', '/sign-in/email-otp']);

/**
 * Allowed domains only (decision 111): an address that has no account and is not on an allowed
 * domain gets no code and no account, and is told to ask an operator. Checked at both steps, so a
 * code issued before the address lost its place cannot make an account.
 */
export function allowedDomains(db: Parameters<typeof maySignIn>[0]) {
    return {
        id: 'allowed-domains',
        hooks: {
            before: [
                {
                    matcher: (context) => SIGN_IN_PATHS.has(context.path ?? ''),
                    handler: createAuthMiddleware(async (ctx) => {
                        const email = (ctx.body as { email?: unknown } | undefined)?.email;
                        if (typeof email === 'string' && (await maySignIn(db, email))) return;
                        throw new APIError('FORBIDDEN', { ...NOT_ADDED });
                    })
                }
            ]
        }
    } satisfies BetterAuthPlugin;
}
