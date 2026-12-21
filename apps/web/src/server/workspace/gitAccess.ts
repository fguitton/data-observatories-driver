import { db } from '@repo/db';
import { hasPermission } from '@repo/db/permissions';
import { RolesCollection } from '@repo/db/roles';
import { ObjectId } from 'mongodb';

import { markAccessTokenUsed, verifyAccessToken } from '~/server/accessTokens';
import { logAuditDenied } from '~/server/audit';
import { collections } from '~/server/collections';
import { canEditProject } from '~/server/projectAuthz';

const challenge = () =>
    new Response(null, {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="Vizzy workspace"' }
    });

/** Basic credentials: the person's email as the username and an access token as the password. */
function credentials(request: Request) {
    const basic = request.headers.get('authorization')?.match(/^Basic (.+)$/i);
    if (!basic) return null;
    const text = Buffer.from(basic[1]!, 'base64').toString();
    const colon = text.indexOf(':');
    return colon < 0 ? null : { username: text.slice(0, colon), token: text.slice(colon + 1) };
}

async function account(owner: string) {
    return collections.users.findOne({
        $or: [
            { id: owner },
            { _id: (/^[a-f0-9]{24}$/i.test(owner) ? new ObjectId(owner) : owner) as ObjectId }
        ]
    });
}

/**
 * Who a Git request comes from, or the refusal to send. The token must be current, belong to the
 * person named as the username, cover this project and, to push, allow pushing; and the person
 * must still be able to edit the project. Expired and revoked tokens are recorded in Activity.
 */
export async function gitAccount(
    request: Request,
    projectId: string,
    path: string
): Promise<
    { email: string; manage: boolean; tokenId: string; id: string; name?: string | null } | Response
> {
    const given = credentials(request);
    if (!given) return challenge();
    const check = await verifyAccessToken(collections.accessTokens, given.token);
    if (!check.ok) {
        if (check.reason !== 'unknown') {
            const owner = await account(check.token.owner);
            await logAuditDenied({
                action: 'ACCESS_TOKEN_REFUSED',
                actorId: owner?.email ? 'user:' + owner.email.toLowerCase() : null,
                projectId,
                resourceType: 'user',
                resourceId: check.token.owner,
                reasonCode: check.reason === 'expired' ? 'TOKEN_EXPIRED' : 'TOKEN_REVOKED',
                changes: { token: check.token._id, name: check.token.name },
                executionContext: {
                    request,
                    surface: 'http',
                    operation: 'git',
                    path: '/api/projects/:projectId/git'
                }
            });
        }
        return challenge();
    }
    const { token } = check;
    const user = await account(token.owner);
    if (!user || user.banned || user.email.toLowerCase() !== given.username.trim().toLowerCase())
        return challenge();
    const actor = await new RolesCollection(db).resolve({
        email: user.email,
        role: user.role ?? undefined
    });
    if (!(await canEditProject(actor, projectId))) return challenge();
    const push =
        path === 'git-receive-pack' ||
        (path === 'info/refs' &&
            new URL(request.url).searchParams.get('service') === 'git-receive-pack');
    if ((token.project && token.project !== projectId) || (push && token.scope !== 'push'))
        return new Response('This access token does not allow that.', { status: 403 });
    await markAccessTokenUsed(collections.accessTokens, token._id);
    return {
        email: user.email,
        manage: hasPermission(actor, 'experiments.manage'),
        tokenId: String(token._id),
        id: String(user._id),
        name: user.name
    };
}
