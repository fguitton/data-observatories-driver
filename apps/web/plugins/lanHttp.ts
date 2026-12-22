import { readFileSync, readdirSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import type { Plugin } from 'vite';

import { prepareLan } from './lanWarmup.ts';

// Only printed locally. No request paths, headers, device identities or query strings.
function descriptors() {
    if (process.platform !== 'linux') return '';
    try {
        const limit = /^Max open files\s+(\S+)/m.exec(
            readFileSync('/proc/self/limits', 'utf8')
        )?.[1];
        return ' fd=' + readdirSync('/proc/self/fd').length + '/' + (limit ?? '?');
    } catch {
        return ' fd=unavailable';
    }
}

const compress = promisify(gzip);

// Only Vite's immutable vendor modules. Let Vite check the host, version,
// ETag and filesystem permissions and produce the complete JS response first.
// Share the compression job across a cold wall without holding the event loop.
function vendorCompression() {
    const cache = new Map<string, Promise<Buffer>>();
    return (res: ServerResponse, acceptsGzip: boolean) => {
        const end = res.end.bind(res);
        res.end = function (this: ServerResponse, body?: unknown, ...args: unknown[]) {
            this.end = end;
            const send = (data: unknown) => Reflect.apply(end, this, [data, ...args]);
            const tag = this.getHeader('etag');
            if (
                this.headersSent ||
                this.statusCode !== 200 ||
                typeof body !== 'string' ||
                body.length < 32768 ||
                typeof tag !== 'string' ||
                !tag.startsWith('W/') ||
                !String(this.getHeader('cache-control')).includes('immutable') ||
                !String(this.getHeader('content-type')).includes('javascript') ||
                this.hasHeader('content-encoding')
            )
                return send(body);
            const vary = this.getHeader('vary');
            this.setHeader('Vary', vary ? String(vary) + ', Accept-Encoding' : 'Accept-Encoding');
            if (!acceptsGzip) return send(body);
            let job = cache.get(tag);
            if (!job) {
                if (cache.size >= 64) cache.delete(cache.keys().next().value!);
                job = compress(body, { level: 1 });
                cache.set(tag, job);
            }
            void job.then(
                (compressed) => {
                    if (this.destroyed || this.writableEnded) return;
                    this.setHeader('Content-Encoding', 'gzip');
                    this.setHeader('Content-Length', compressed.length);
                    send(compressed);
                },
                () => {
                    cache.delete(tag);
                    if (!this.destroyed && !this.writableEnded) send(body);
                }
            );
            return this;
        } as ServerResponse['end'];
    };
}

export function lanHttp(): Plugin | undefined {
    if (!process.env.VIZZY_DEV_LAN) return;
    return {
        name: 'vizzy-lan-http',
        apply: 'serve',
        enforce: 'pre',
        // Vite serializes an inline map for every GET, including repeat requests
        // for the same prebundled vendor JS. An explicit empty map also suppresses
        // its expensive per-response fallback map. Keep application maps and HMR.
        transform(code, id) {
            if (
                this.environment.name !== 'client' ||
                !id.includes('/node_modules/.vite/deps/') ||
                !id.split('?')[0].endsWith('.js')
            )
                return;
            return { code: code + '\n', map: { mappings: '' } };
        },
        configureServer(server) {
            const warm = prepareLan(server);
            const compressVendor = vendorCompression();
            const active = new Map<object, number>();
            let received = 0;
            let finished = 0;
            let aborted = 0;
            let ingress = 0;
            let previous = performance.now();
            const timer = setInterval(() => {
                const now = performance.now();
                const lag = Math.round(Math.max(0, now - previous - 5000));
                previous = now;
                const oldest = Math.round(now - (active.values().next().value ?? now));
                if (process.env.VIZZY_LAN_TRACE === '1' || oldest > 5000 || lag > 1000)
                    console.info(
                        `[lan-http] pid=${process.pid} received=${received} finished=${finished} aborted=${aborted}` +
                            ` pending=${active.size} oldestMs=${oldest} loopLagMs=${lag} probes=${ingress}` +
                            ` rssMiB=${Math.round(process.memoryUsage().rss / 1048576)}${descriptors()}`
                    );
                received = finished = aborted = ingress = 0;
            }, 5000);
            timer.unref();
            server.httpServer?.once('close', () => clearInterval(timer));
            server.middlewares.use((req, res, next) => {
                received++;
                active.set(res, performance.now());
                res.once('finish', () => {
                    if (active.delete(res)) finished++;
                });
                res.once('close', () => {
                    if (active.delete(res)) aborted++;
                });
                if (req.method === 'GET' && req.url === '/__vizzy/ready') {
                    res.setHeader('Cache-Control', 'no-store');
                    res.statusCode = warm() === 'ready' ? 204 : 503;
                    res.end();
                    return;
                }
                // During a restart Vite's own HMR client can reload all 64 documents
                // independently of bus retries. Let early browsers wait off-server.
                if (
                    req.method === 'GET' &&
                    /^\/wall\/?(?:\?|$)/.test(req.url ?? '') &&
                    req.headers['sec-fetch-mode'] === 'navigate' &&
                    warm() === 'starting'
                ) {
                    res.setHeader('Cache-Control', 'no-store');
                    res.setHeader('Content-Type', 'text/html; charset=utf-8');
                    res.end(
                        '<!doctype html><meta http-equiv="refresh" content="' +
                            (2 + Math.floor(Math.random() * 5)) +
                            '"><title>Starting display</title><style>html{background:black}</style>'
                    );
                    return;
                }
                if (req.method === 'GET' && req.url === '/__vizzy/ingress') {
                    ingress++;
                    res.setHeader('Cache-Control', 'no-store');
                    res.statusCode = 204;
                    res.end();
                    return;
                }
                if (
                    req.method === 'GET' &&
                    /^\/node_modules\/\.vite\/deps\/[\w@.-]+\.js\?v=[a-f0-9]+$/i.test(req.url ?? '')
                )
                    compressVendor(
                        res,
                        !!req.headers['accept-encoding']
                            ?.split(',')
                            .some((part) => part.trim().toLowerCase() === 'gzip')
                    );
                next();
            });
        }
    };
}
