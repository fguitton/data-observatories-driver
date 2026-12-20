import { expect, test } from 'bun:test';

import { authPeer, dispatchCode, handleSignIn, peerHeader } from '@repo/auth/dispatch';

test('direct sign-in ignores supplied identity and trusted gateways use the last forwarded address', async () => {
    const request = Object.assign(
        new Request('http://localhost/', {
            headers: { 'x-forwarded-for': '192.0.2.2, 192.0.2.4', [peerHeader]: '192.0.2.3' }
        }),
        { ip: '127.0.0.1' }
    );
    expect(authPeer(request, false)).toBe('127.0.0.1');
    expect(authPeer(request, true)).toBe('192.0.2.4');
    await handleSignIn(request, async (clean) => {
        expect(clean.headers.get(peerHeader)).not.toBe('192.0.2.3');
        return new Response();
    });
});
test('delivery and limits are scoped to each simultaneous sign-in request', async () => {
    const request = () => new Request('http://localhost/');
    const send = (ok: boolean, allowed = true) =>
        handleSignIn(request(), async () => {
            await dispatchCode(
                (ip) => allowed && ip === 'shared',
                async () => {
                    await Bun.sleep(5);
                    if (!ok) throw Error('smtp');
                }
            );
            return new Response();
        });
    const results = await Promise.all([send(false), send(true), send(true, false)]);
    expect(results.map((r) => r.status)).toEqual([503, 200, 429]);
});
