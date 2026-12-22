import { get as httpGet, type IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import type { Duplex } from 'node:stream';

import type { ViteDevServer } from 'vite';

// Don't reuse an HTML response: it contains a per-request nonce and session state.
function primeWall(server: ViteDevServer, signal: AbortSignal) {
    const address = server.httpServer?.address();
    if (!address || typeof address === 'string') throw Error('Missing LAN listener');
    const tls = server.config.server.https;
    return new Promise<void>((resolve, reject) => {
        const get = tls ? httpsGet : httpGet;
        const req = get(
            {
                hostname: '127.0.0.1',
                port: address.port,
                path: '/wall',
                signal,
                ...(tls && { ca: tls.cert })
            },
            (res) => {
                res.once('error', reject);
                res.once('end', () =>
                    res.statusCode === 200
                        ? resolve()
                        : reject(Error('Wall returned HTTP ' + res.statusCode))
                );
                res.resume();
            }
        );
        req.once('error', reject);
    });
}

// Nitro forwards upgrades outside the Connect middleware chain. A wave of
// /bus handshakes during SSR bootstrap can stall Vite's module runner. Reject
// promptly so clients back off instead of queueing in that runner. Keep Vite's
// own HMR protocol and other upgrades intact, and restore the listeners once.
function deferBus(listener: NonNullable<ViteDevServer['httpServer']>) {
    const handlers = listener.rawListeners('upgrade');
    const gate = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        if (req.url?.split('?', 1)[0] === '/bus') {
            socket.end(
                'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 2\r\nContent-Length: 0\r\n\r\n'
            );
            return;
        }
        for (const handler of handlers) Reflect.apply(handler, listener, [req, socket, head]);
    };
    for (const handler of handlers) listener.off('upgrade', handler);
    listener.on('upgrade', gate);
    let restored = false;
    return () => {
        if (restored) return;
        restored = true;
        listener.off('upgrade', gate);
        for (const handler of handlers) listener.on('upgrade', handler);
    };
}

export function prepareLan(server: ViteDevServer) {
    const listener = server.httpServer;
    const abort = new AbortController();
    let status: 'starting' | 'ready' | 'failed' = 'starting';
    listener?.once('close', () => abort.abort());
    listener?.once('listening', () => {
        const resumeBus = deferBus(listener);
        const start = performance.now();
        console.info(
            '[lan-http] Preparing Studio. Wait for the LAN ready message before launching screens.'
        );
        // Cold transforms took nearly two minutes in a 64-screen rehearsal.
        const timeout = setTimeout(() => abort.abort(), 180_000);
        const warm = async () => {
            const client = server.environments.client;
            const routes = [
                '/src/routes/wall/index.tsx',
                '/src/routes/gallery/index.tsx',
                '/src/routes/_auth/quarry/editor/$projectId/$commitId/$slideId.tsx',
                '/src/routes/_auth/quarry/projects/$projectId/source.tsx'
            ];
            // TanStack wraps each route in a small lazy loader. The browser asks
            // for the component separately, so preparing just the loader misses it.
            const entries = [
                '/src/client.tsx',
                ...routes.flatMap((path) => [path, path + '?tsr-split=component']),
                '/src/lib/wallBackground.worker.ts',
                '/src/lib/studioTypes.worker.ts',
                '/src/lib/studioEditor.ts'
            ];
            await primeWall(server, abort.signal);
            for (const url of entries) {
                abort.signal.throwIfAborted();
                if (!(await client.transformRequest(url))) throw Error('Could not prepare ' + url);
            }
            await client.waitForRequestsIdle();
            abort.signal.throwIfAborted();
        };
        const stopped = () => {
            resumeBus();
            if (status !== 'starting') return;
            status = 'failed';
            if (listener.listening)
                console.warn('[lan-http] Warm-up timed out. Falling back to on-demand transforms.');
        };
        abort.signal.addEventListener('abort', stopped, { once: true });
        void warm()
            .then(
                () => {
                    status = 'ready';
                    console.info(
                        '[lan-http] LAN ready in ' + Math.round(performance.now() - start) + 'ms'
                    );
                },
                (error) => {
                    if (abort.signal.aborted) return;
                    status = 'failed';
                    console.warn(
                        '[lan-http] Warm-up failed. Falling back to on-demand transforms.',
                        error
                    );
                }
            )
            .finally(() => {
                resumeBus();
                clearTimeout(timeout);
            });
    });
    return () => status;
}
