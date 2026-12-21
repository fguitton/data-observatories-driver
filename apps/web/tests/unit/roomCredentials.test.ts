import { expect, test } from 'bun:test';

import type { PeerEntry } from '../../src/lib/busState.state';
import { getBearerToken } from '../../src/lib/portalHttp';
import { reconcileControllerGrants } from '../../src/server/bus/controllerGrants';

test('Portal credentials must come from the Authorization header', () => {
    const url = 'https://example.test/?_gem_t=legacy&_viz_t=legacy';
    expect(getBearerToken(new Request(url))).toBeNull();
    expect(getBearerToken(new Request(url, { headers: { Authorization: 'Bearer current' } }))).toBe(
        'current'
    );
});

test('expiry and explicit revocation close only the affected controller sockets', async () => {
    const closed: string[] = [];
    const peer = (grantId: string, expiresAt = Date.now() + 60000) =>
        ({
            meta: { authContext: grantId ? { portal: { grantId, expiresAt } } : {} },
            peer: { close: () => closed.push(grantId) }
        }) as unknown as PeerEntry;
    const peers = new Set([peer('revoked'), peer('valid'), peer('expired', 1), peer('')]);
    const lookups: unknown[] = [];
    await reconcileControllerGrants([peers], {
        find(query: { _id: { $in: string[] } }) {
            lookups.push(query._id.$in);
            peers.add(peer('just-renewed'));
            return { toArray: async () => [{ _id: 'valid' }] };
        }
    } as unknown as Parameters<typeof reconcileControllerGrants>[1]);
    expect(lookups).toEqual([['revoked', 'valid']]);
    expect(closed).toEqual(['expired', 'revoked']);
});
