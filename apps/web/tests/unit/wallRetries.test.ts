import { expect, test } from 'bun:test';

import { ReconnectingWebSocket, retryDelay, wallRetries } from '../../src/lib/reconnectingWs';

test('wall retries spread after an outage, even at the backoff cap', () => {
    expect(retryDelay(wallRetries.initialDelay, 0)).toBe(600);
    expect(retryDelay(wallRetries.initialDelay, 1)).toBe(1200);
    expect(retryDelay(wallRetries.maxDelay, 0)).toBe(5000);
    expect(retryDelay(wallRetries.maxDelay, 1)).toBe(10000);
    expect(wallRetries.maxAttempts).toBe(Infinity);
});

// Exercise the browser client's actual transport across two outages. The separate
// LAN rehearsal also checks signed device hydration against a seeded application.
test('64 wall connections rejoin the current slide on each restart', async () => {
    let slide = 1;
    const start = (port: number) =>
        Bun.serve({
            hostname: '127.0.0.1',
            port,
            fetch(req, server) {
                if (!server.upgrade(req)) return new Response('HTTP available');
            },
            websocket: {
                message(ws, screen) {
                    ws.send(screen + '@' + slide);
                }
            }
        });
    let server = start(0);
    const port = server.port!;
    const screens = new Map<number, string>();
    const clients = Array.from({ length: 64 }, (_, i) => {
        const client = new ReconnectingWebSocket('ws://127.0.0.1:' + port, {
            ...wallRetries,
            initialDelay: 100,
            maxDelay: 400,
            onOpen: () => client.send(String(i)),
            onMessage: ({ data }) => screens.set(i, data)
        });
        return client;
    });
    try {
        for (; slide <= 3; slide++) {
            if (slide > 1) {
                await server.stop(true);
                screens.clear();
                server = start(port);
            }
            for (let retry = 0; retry < 150 && screens.size < 64; retry++) await Bun.sleep(20);
            expect(screens.size).toBe(64);
            expect(clients.every((_, i) => screens.get(i) === i + '@' + slide)).toBe(true);
            expect(await (await fetch('http://127.0.0.1:' + port)).text()).toBe('HTTP available');
        }
    } finally {
        clients.forEach((c) => c.destroy());
        await server.stop(true);
    }
}, 12000);
