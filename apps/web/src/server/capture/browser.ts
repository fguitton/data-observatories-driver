import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Browser, Route } from 'playwright';

import type { CaptureScene } from '~/lib/capture';

export const captureRoot = () => join(process.cwd(), '.output', 'capture');
const origin = 'https://capture.invalid';
export type Resources = {
    media: (path: string, range?: string) => Promise<Response>;
    asset: (name: string, input: unknown) => Promise<unknown>;
};

export async function startBrowser() {
    const { chromium } = await import('playwright');
    const env: Record<string, string> = {};
    for (const name of [
        'PATH',
        'HOME',
        'USERPROFILE',
        'SystemRoot',
        'TEMP',
        'TMP',
        'TMPDIR',
        'LANG',
        'LOCALAPPDATA',
        'WINDIR'
    ])
        if (process.env[name]) env[name] = process.env[name]!;
    return chromium.launch({
        chromiumSandbox: true,
        executablePath: process.env.CHROMIUM_PATH,
        env,
        timeout: 20000,
        args: [
            '--disable-background-networking',
            '--host-resolver-rules=MAP * ~NOTFOUND',
            '--disable-extensions'
        ]
    });
}

async function serve(route: Route, root: string, resources: Resources) {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) throw Error('External content');
    const path = url.pathname;
    if (path === '/capture-asset' && request.method() === 'POST') {
        const body = request.postData() ?? '';
        if (body.length > 16384) throw Error('Invalid request');
        const { name, input } = JSON.parse(body);
        if (!['#asset', '#assetInfo', '#assetPart', '#assetTile'].includes(name))
            throw Error('Invalid request');
        return route.fulfill({ json: await resources.asset(name, input) });
    }
    if (request.method() !== 'GET') throw Error('Unavailable');
    if (
        path === '/' ||
        path === '/workspace-host.html' ||
        /^\/assets\/[a-zA-Z0-9_-]+\.(js|css|woff2?)$/.test(path)
    ) {
        const headers: Record<string, string> =
            path === '/'
                ? {
                      'Content-Security-Policy':
                          "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'"
                  }
                : {};
        return route.fulfill({
            path: join(root, path === '/' ? 'index.html' : path.slice(1)),
            headers
        });
    }
    const response = await resources.media(path + url.search, request.headers().range);
    if (!response.ok) throw Error('Unavailable');
    return route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer())
    });
}

/** One clean browser context per tile. No HTTP listener, external requests, session cookies or gateway credentials. */
export async function captureTile(
    browser: Browser,
    scene: CaptureScene,
    col: number,
    row: number,
    resources: Resources,
    root = captureRoot()
) {
    const context = await browser.newContext({
        viewport: { width: scene.layout.screenWidth, height: scene.layout.screenHeight },
        deviceScaleFactor: 1,
        serviceWorkers: 'block',
        acceptDownloads: false,
        timezoneId: 'UTC'
    });
    try {
        let failure: Error | undefined;
        let count = 0;
        await context.routeWebSocket('**/*', (socket) => socket.close());
        await context.route('**/*', async (route) => {
            try {
                if (++count > 2048) throw Error('Resource limit');
                await serve(route, root, resources);
            } catch {
                failure = Error('Slide needs unavailable media or external content');
                await route.abort().catch(() => {});
            }
        });
        const page = await context.newPage();
        page.on('pageerror', () => {
            failure = Error('Screen program failed');
        });
        await page.clock.setFixedTime(new Date(scene.now));
        // The SDK derives presentationTime from both epoch and RAF sample times.
        await page.addInitScript(() => {
            if (window === top) return;
            const raf = window.requestAnimationFrame.bind(window);
            Object.defineProperty(performance, 'now', { value: () => 2000 });
            window.requestAnimationFrame = (cb) => raf(() => cb(2000));
        });
        await page.goto(origin + '/?c=' + col + '&r=' + row, { timeout: 10000 });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                page.evaluate(({ scene, col, row }) => window.renderStill(scene, col, row), {
                    scene,
                    col,
                    row
                }),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(
                        () => reject(failure ?? Error('Screen readiness timeout')),
                        20000
                    );
                })
            ]);
        } finally {
            clearTimeout(timer);
        }
        const bytes = await page.screenshot({ type: 'png', timeout: 10000 });
        if (failure) throw failure;
        return bytes;
    } finally {
        await context.close();
    }
}

export async function checkBundle() {
    const html = await readFile(join(captureRoot(), 'index.html'), 'utf8');
    if (!html.includes('type="module"')) throw Error('Capture app unavailable');
    return createHash('sha256')
        .update(html)
        .update(await readFile(join(captureRoot(), 'workspace-host.html')))
        .digest('hex');
}
