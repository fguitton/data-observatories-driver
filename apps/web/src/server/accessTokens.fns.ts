import { adminMiddleware, authMiddleware } from '@repo/auth/tanstack/middleware';
import { getConfigValue } from '@repo/db/config';
import type { AuthContext } from '@repo/db/documents';
import { createServerFn } from '@tanstack/react-start';

import { z } from '~/lib/zod';

import {
    TOKEN_MAX_DAYS_KEY,
    TOKEN_NAME_MAX,
    TOKEN_SCOPES,
    issueAccessToken,
    listAccessTokens,
    renewAccessToken,
    revokeAccessToken,
    revokeAllAccessTokens,
    tokenMaxDays,
    type AccessTokenRow
} from './accessTokens';
import { logAuditSuccess } from './audit';
import { collections, dbCol } from './collections';
import { actorFromAuthContext, canEditProject } from './projectAuthz';

let indexed: Promise<unknown> | null = null;
/** The tokens collection, with its one index for listing a person's tokens. */
function tokens() {
    indexed ??= collections.accessTokens
        .createIndex({ owner: 1, revoked: 1, created: -1 })
        .catch(() => (indexed = null));
    return collections.accessTokens;
}

/** Each row with its project's name, so the list never shows a bare id. */
async function named(rows: AccessTokenRow[]) {
    const names = new Map<string, string | null>();
    for (const id of new Set(rows.flatMap((r) => (r.project ? [r.project] : []))))
        names.set(id, (await dbCol.projects.findById(id).catch(() => null))?.name ?? null);
    return rows.map((r) => ({
        ...r,
        projectName: r.project ? (names.get(r.project) ?? null) : null
    }));
}
export type NamedAccessToken = Awaited<ReturnType<typeof named>>[number];

/** The longest a token may last now, as administrators set it in Settings. */
async function maxDays() {
    return tokenMaxDays(await getConfigValue<number>(TOKEN_MAX_DAYS_KEY));
}

type Context = { user: { id: string; email: string }; authContext: AuthContext };
function refuseWhileActing(context: Context) {
    if (context.authContext.user?.impersonatedBy)
        throw new Error('You can’t change access tokens while acting as someone else.');
}

// The signed-in person's own tokens: none of these accepts another account.
export const $listMyAccessTokens = createServerFn({ method: 'GET' })
    .middleware([authMiddleware])
    .handler(async ({ context }) => ({
        tokens: await named(await listAccessTokens(tokens(), context.user.id)),
        maxDays: await maxDays()
    }));

export const $createAccessToken = createServerFn({ method: 'POST' })
    .middleware([authMiddleware])
    .validator(
        z.object({
            name: z.string().max(TOKEN_NAME_MAX * 2),
            project: z
                .string()
                .regex(/^[a-f0-9]{24}$/)
                .nullable(),
            scope: z.enum(TOKEN_SCOPES),
            days: z.number().int()
        })
    )
    .handler(async ({ context, data }) => {
        refuseWhileActing(context);
        const actor = actorFromAuthContext(context.authContext);
        if (data.project && !(actor && (await canEditProject(actor, data.project))))
            throw new Error('You can only make a token for a project you edit.');
        const made = await issueAccessToken(
            tokens(),
            { owner: context.user.id, ...data },
            await maxDays()
        );
        await logAuditSuccess({
            action: 'ACCESS_TOKEN_CREATED',
            authContext: context.authContext,
            projectId: data.project,
            resourceType: 'user',
            resourceId: context.user.id,
            changes: {
                token: made.row.id,
                name: made.row.name,
                scope: made.row.scope,
                expires: made.row.expires
            }
        });
        return { token: made.token, row: (await named([made.row]))[0]! };
    });

export const $revokeMyAccessToken = createServerFn({ method: 'POST' })
    .middleware([authMiddleware])
    .validator(z.object({ id: z.string().regex(/^[a-f0-9]{24}$/) }))
    .handler(async ({ context, data }) => {
        refuseWhileActing(context);
        const token = await revokeAccessToken(tokens(), {
            id: data.id,
            owner: context.user.id,
            by: context.user.email
        });
        if (!token) throw new Error('This token is already revoked. Reload the list.');
        await logAuditSuccess({
            action: 'ACCESS_TOKEN_REVOKED',
            authContext: context.authContext,
            resourceType: 'user',
            resourceId: context.user.id,
            changes: { token: token._id, name: token.name }
        });
    });

export const $renewMyAccessToken = createServerFn({ method: 'POST' })
    .middleware([authMiddleware])
    .validator(z.object({ id: z.string().regex(/^[a-f0-9]{24}$/), days: z.number().int() }))
    .handler(async ({ context, data }) => {
        refuseWhileActing(context);
        const row = await renewAccessToken(
            tokens(),
            { id: data.id, owner: context.user.id, days: data.days },
            await maxDays()
        );
        await logAuditSuccess({
            action: 'ACCESS_TOKEN_RENEWED',
            authContext: context.authContext,
            resourceType: 'user',
            resourceId: context.user.id,
            changes: { token: row.id, name: row.name, expires: row.expires }
        });
        return (await named([row]))[0]!;
    });

// Other people's tokens: administrators only, from People (A04). Operators hold no token powers.
function staff(context: Context) {
    if (context.authContext.user?.role !== 'admin') throw new Error('Forbidden');
    refuseWhileActing(context);
}
const Person = z.object({ userId: z.string().min(1).max(64) });

export const $adminListAccessTokens = createServerFn({ method: 'GET' })
    .middleware([adminMiddleware])
    .validator(Person)
    .handler(async ({ context, data }) => {
        staff(context);
        return named(await listAccessTokens(tokens(), data.userId));
    });

export const $adminRevokeAccessToken = createServerFn({ method: 'POST' })
    .middleware([adminMiddleware])
    .validator(Person.extend({ id: z.string().regex(/^[a-f0-9]{24}$/) }))
    .handler(async ({ context, data }) => {
        staff(context);
        const token = await revokeAccessToken(tokens(), {
            id: data.id,
            owner: data.userId,
            by: context.user.email
        });
        if (!token) throw new Error('This token is already revoked. Reload the list.');
        await logAuditSuccess({
            action: 'ACCESS_TOKEN_REVOKED',
            authContext: context.authContext,
            resourceType: 'user',
            resourceId: data.userId,
            changes: { token: token._id, name: token.name }
        });
    });

export const $adminRevokeAllAccessTokens = createServerFn({ method: 'POST' })
    .middleware([adminMiddleware])
    .validator(Person)
    .handler(async ({ context, data }) => {
        staff(context);
        const count = await revokeAllAccessTokens(tokens(), {
            owner: data.userId,
            by: context.user.email
        });
        if (count)
            await logAuditSuccess({
                action: 'ACCESS_TOKENS_REVOKED',
                authContext: context.authContext,
                resourceType: 'user',
                resourceId: data.userId,
                changes: { tokens: count }
            });
        return { count };
    });
