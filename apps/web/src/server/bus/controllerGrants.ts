import type { Collection } from 'mongodb';

import type { PeerEntry } from '~/lib/busState.state';
import type { PortalGrant } from '~/lib/portalTokens';

export async function reconcileControllerGrants(
    controllers: Iterable<Set<PeerEntry>>,
    grants: Pick<Collection<PortalGrant>, 'find'>
) {
    // Only inspect peers present when this read started. A renewal racing the
    // read will have a different socket, even if it belongs to the same wall.
    const active = [...controllers]
        .flatMap((entries) => [...entries])
        .flatMap((entry) => {
            const grant = entry.meta.authContext?.portal;
            if (grant?.expiresAt && grant.expiresAt <= Date.now()) {
                entry.peer.close(1008, 'Portal grant expired');
                return [];
            }
            return grant?.grantId ? [{ entry, id: grant.grantId }] : [];
        });
    if (active.length) {
        const current = await grants
            .find(
                { _id: { $in: active.map((a) => a.id) }, $expr: { $gt: ['$expiresAt', '$$NOW'] } },
                { projection: { _id: 1 } }
            )
            .toArray();
        const valid = new Set(current.map((g) => g._id));
        for (const { entry, id } of active)
            if (!valid.has(id)) entry.peer.close(1008, 'Portal grant revoked');
    }
}
