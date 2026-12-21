import { authMiddleware } from '@repo/auth/tanstack/middleware';
import { db } from '@repo/db';
import type { AuthContext } from '@repo/db/documents';
import { hasPermission } from '@repo/db/permissions';
import { createServerFn } from '@tanstack/react-start';

import { z } from '~/lib/zod';

import { logAudit } from './audit';
import { reviewMedia, replaceInDrafts } from './mediaSwap';
import { actorFromAuthContext, canEditProject } from './projectAuthz';

function access(auth?: AuthContext) {
    const actor = actorFromAuthContext({ user: auth?.user });
    if (!actor) throw Error('Sign in to review usage.');
    return {
        shared: hasPermission(actor, 'media.public'),
        email: actor.email,
        edit: (id: string) => canEditProject(actor, id)
    };
}
const id = z.string().regex(/^[a-f0-9]{24}$/);
export const $reviewMedia = createServerFn({ method: 'GET' })
    .validator(z.object({ id }))
    .middleware([authMiddleware])
    .handler(({ data, context }) => reviewMedia(db, data.id, access(context.authContext)));
export const $replaceInDrafts = createServerFn({ method: 'POST' })
    .validator(z.object({ id, target: id, review: z.string().regex(/^[a-f0-9]{64}$/) }))
    .middleware([authMiddleware])
    .handler(async ({ data, context }) => {
        const actor = access(context.authContext);
        const { mergeDeps } = await import('./workspace/api');
        return replaceInDrafts(db, data.id, data.target, data.review, actor, {
            ...(await mergeDeps()),
            audit: (session, projectId, heads, keys) =>
                logAudit(
                    {
                        action: 'ASSET_REPLACED_IN_DRAFTS',
                        actorId: actor.email,
                        projectId,
                        resourceType: 'asset',
                        resourceId: data.id,
                        outcome: 'success',
                        authContext: context.authContext,
                        changes: { target: data.target, heads, keys }
                    },
                    session
                )
        });
    });
