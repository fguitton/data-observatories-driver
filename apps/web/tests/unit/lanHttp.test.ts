import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';

import { lanHttp } from '../../plugins/lanHttp';

test('LAN only compresses immutable Vite dependency responses and respects negotiation', async () => {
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
        Reflect.apply(hook, {}, [{ httpServer: server, middlewares: { use } }]);
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw Error('No TCP listener');
        const get = (path: string, encoding = 'gzip') =>
            fetch('http://127.0.0.1:' + address.port + path, {
                headers: { 'accept-encoding': encoding }
            });
        expect((await get('/__vizzy/ingress')).status).toBe(204);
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
