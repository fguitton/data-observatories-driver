import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { connect } from 'node:net';

import { lanHttp } from '../../plugins/lanHttp';

test('LAN defers screens until ready and compresses only negotiated immutable Vite dependencies', async () => {
    const previous = process.env.VIZZY_DEV_LAN;
    const server = createServer();
    const vendor = '/node_modules/.vite/deps/example.js?v=abc123';
    const source = 'export default "' + 'z'.repeat(65000) + '";';
    try {
        delete process.env.VIZZY_DEV_LAN;
        expect(lanHttp()).toBeUndefined();
        process.env.VIZZY_DEV_LAN = '1';
        const hook = lanHttp()?.configureServer;
        if (typeof hook !== 'function') throw Error('Missing LAN hook');
        const use = (handler: (...args: [...Parameters<RequestListener>, () => void]) => void) => {
            server.on('request', (req, res) =>
                handler(req, res, () => {
                    res.setHeader('content-type', 'text/javascript');
                    res.setHeader('cache-control', 'max-age=31536000,immutable');
                    res.setHeader('etag', 'W/"vendor"');
                    res.end(source);
                })
            );
        };
        const idle = Promise.withResolvers<void>();
        const prepared: string[] = [];
        const client = {
            transformRequest: async (url: string) => {
                prepared.push(url);
                return { code: 'test' };
            },
            waitForRequestsIdle: () => idle.promise
        };
        Reflect.apply(hook, {}, [
            {
                httpServer: server,
                middlewares: { use },
                config: { server: {} },
                environments: { client }
            }
        ]);
        server.on('upgrade', (_request, socket) =>
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        );
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw Error('No TCP listener');
        const upgrade = async (path: string) => {
            const socket = connect(address.port, '127.0.0.1');
            try {
                socket.write(
                    'GET ' +
                        path +
                        ' HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
                );
                const [response] = await once(socket, 'data');
                return response.toString().split(' ')[1];
            } finally {
                socket.destroy();
            }
        };
        const get = (path: string, encoding = 'gzip') =>
            fetch('http://127.0.0.1:' + address.port + path, {
                headers: { 'accept-encoding': encoding }
            });
        expect((await get('/__vizzy/ingress')).status).toBe(204);
        expect((await get('/__vizzy/ready')).status).toBe(503);
        expect(await upgrade('/bus')).toBe('503');
        expect(await upgrade('/?token=hmr')).toBe('403');
        const navigate = () =>
            fetch('http://127.0.0.1:' + address.port + '/wall?w=test&c=1&r=0', {
                headers: { 'sec-fetch-mode': 'navigate' }
            });
        const early = await navigate();
        expect(early.headers.get('cache-control')).toBe('no-store');
        expect(await early.text()).toContain('http-equiv="refresh"');
        idle.resolve();
        for (let i = 0; i < 100 && (await get('/__vizzy/ready')).status === 503; i++)
            await Bun.sleep(5);
        expect((await get('/__vizzy/ready')).status).toBe(204);
        expect(await upgrade('/bus')).toBe('403');
        for (const route of [
            '/source.tsx',
            '/$slideId.tsx',
            '/wall/index.tsx',
            '/gallery/index.tsx'
        ])
            expect(prepared.some((path) => path.endsWith(route + '?tsr-split=component'))).toBe(
                true
            );
        expect(await (await navigate()).text()).toBe(source);
        await Promise.all(
            Array.from({ length: 8 }, async () => {
                const response = await get(vendor);
                expect(response.headers.get('Content-Encoding')).toBe('gzip');
                expect(await response.text()).toBe(source);
            })
        );
        for (const response of [
            await get(vendor, 'gzip;q=0'),
            await get('/src/example.js?v=abc123')
        ]) {
            expect(response.headers.get('Content-Encoding')).toBeNull();
            expect(await response.text()).toBe(source);
        }
    } finally {
        server.close();
        if (previous === undefined) delete process.env.VIZZY_DEV_LAN;
        else process.env.VIZZY_DEV_LAN = previous;
    }
});
