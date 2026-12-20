import { AsyncLocalStorage } from 'node:async_hooks';
import { isIP } from 'node:net';

export const peerHeader = 'x-vizzy-auth-peer';
const trustForwarded = ['true', '1', 'yes', 'on'].includes(
    (process.env.TRUST_FORWARDED_HEADERS ?? '').toLowerCase()
);

export function authPeer(
    request: Request & { ip?: string; context?: { clientAddress?: string } },
    trust = trustForwarded
) {
    if (trust) {
        const proxy =
            request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() ||
            request.headers.get('x-real-ip')?.trim() ||
            request.headers.get('cf-connecting-ip')?.trim();
        if (proxy && isIP(proxy)) return proxy;
    }
    const direct = request.context?.clientAddress || request.ip;
    return direct && isIP(direct) ? direct : undefined;
}

type Attempt = { peer: string; failure?: 429 | 503 };
const current = new AsyncLocalStorage<Attempt>();
let last: { at: number; delivered: boolean; shared: boolean } | null = null;
export function signInHealth() {
    return last;
}

// Better Auth awaits its mail callback but catches rejected background tasks.
// Carry the result only to the request that triggered that callback.
export async function handleSignIn(
    request: Request,
    handler: (request: Request) => Promise<Response>
) {
    const peer = authPeer(request);
    const headers = new Headers(request.headers);
    headers.delete(peerHeader);
    if (peer) headers.set(peerHeader, peer);
    const attempt: Attempt = { peer: peer ?? 'shared' };
    const response = await current.run(attempt, () => handler(new Request(request, { headers })));
    if (!response.ok || !attempt.failure) return response;
    const limited = attempt.failure === 429;
    return Response.json(
        {
            code: limited ? 'OTP_LIMIT' : 'OTP_UNAVAILABLE',
            message: limited ? 'Too many requests.' : 'Sign-in email unavailable.'
        },
        { status: attempt.failure, headers: { 'Cache-Control': 'no-store' } }
    );
}
export async function dispatchCode(
    allowed: (peer: string) => boolean,
    deliver: () => Promise<void>
) {
    const attempt = current.getStore();
    const peer = attempt?.peer ?? 'shared';
    if (!allowed(peer)) {
        if (!attempt) throw Error('Too many sign-in requests');
        attempt.failure = 429;
        return;
    }
    try {
        await deliver();
        last = { at: Date.now(), delivered: true, shared: peer === 'shared' };
    } catch {
        last = { at: Date.now(), delivered: false, shared: peer === 'shared' };
        console.error(
            '[AuthMail] Sign-in email unavailable. Check the gateway mail configuration.'
        );
        if (!attempt) throw Error('Sign-in email unavailable');
        attempt.failure = 503;
    }
}
