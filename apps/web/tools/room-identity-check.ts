// Real browser storage and transferred ports. All hosts are intercepted, no backend required.
import assert from 'node:assert/strict';

import { chromium } from 'playwright';

async function bundle(entry: string) {
    const result = await Bun.build({
        entrypoints: [entry],
        target: 'browser',
        format: 'esm',
        define: { 'process.env.NODE_ENV': '"production"' }
    });
    if (!result.success) throw new AggregateError(result.logs);
    return result.outputs[0].text();
}
const identity = await bundle('src/lib/deviceIdentity.ts');
const gallery = await bundle('tools/controller-fixture.tsx');
const client = await bundle('../../packages/sdk/controller.js');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
    const context = await browser.newContext();
    const host = 'https://room.example';
    const external = 'https://controller.example/panel';
    const errors: string[] = [];
    await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        assert(!url.searchParams.has('_viz_t') && !url.searchParams.has('_gem_t'));
        const code = (
            {
                '/identity.js': identity,
                '/gallery.js': gallery,
                '/controller.js': client
            } as Record<string, string>
        )[url.pathname];
        if (code) return route.fulfill({ contentType: 'text/javascript', body: code });
        if (url.pathname === '/redirect' && url.origin !== host)
            return route.fulfill({
                contentType: 'text/html',
                body: `<script>location.replace('${host}/panel')</script>`
            });
        const script =
            url.pathname === '/panel'
                ? `import {connectGalleryController} from '/controller.js';
        window.received=[];connectGalleryController('${host}','room', token=>window.received.push(token));`
                : url.pathname === '/gallery'
                  ? "import '/gallery.js';"
                  : "import * as id from '/identity.js';window.id=id;";
        return route.fulfill({
            contentType: 'text/html',
            body: `<main></main><script type="module">${script}</script>`
        });
    });
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(host + '/wall?c=1&r=0&w=lab');
    const key = 'vizzy_device_identity_wall_c1r0_lab_default';
    const pub = await page.evaluate(async (key) => {
        const algo = { name: 'ECDSA', namedCurve: 'P-256' };
        const pair = await crypto.subtle.generateKey(algo, true, ['sign', 'verify']);
        const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
        localStorage.setItem(
            key,
            JSON.stringify({
                v: 1,
                pub,
                priv: await crypto.subtle.exportKey('jwk', pair.privateKey)
            })
        );
        return JSON.stringify(pub);
    }, key);
    const second = await context.newPage();
    await second.goto(page.url());
    const read = async (p: typeof page, kind = 'wall') =>
        p.evaluate(async (kind) => {
            const device = await (window as any).id.getOrCreateDeviceIdentity(kind);
            const raw = await device.signPayload('room');
            const signature = Uint8Array.from(
                atob(raw.replaceAll('-', '+').replaceAll('_', '/')),
                (x) => x.charCodeAt(0)
            );
            const publicKey = await crypto.subtle.importKey(
                'jwk',
                JSON.parse(device.publicKey),
                { name: 'ECDSA', namedCurve: 'P-256' },
                false,
                ['verify']
            );
            if (
                !(await crypto.subtle.verify(
                    { name: 'ECDSA', hash: 'SHA-256' },
                    publicKey,
                    signature,
                    new TextEncoder().encode('room')
                ))
            )
                throw Error('Signature failed');
            return device.publicKey;
        }, kind);
    assert.deepEqual(await Promise.all([read(page), read(second)]), [pub, pub]);
    assert.deepEqual(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), key), {
        v: 2,
        slot: 'wall'
    });
    assert.equal(
        await page.evaluate(async () => {
            const db = await new Promise<IDBDatabase>((resolve) => {
                const req = indexedDB.open('vizzy-device-identities');
                req.onsuccess = () => resolve(req.result);
            });
            const stored = await new Promise<any>((resolve) => {
                const req = db.transaction('devices').objectStore('devices').get('wall');
                req.onsuccess = () => resolve(req.result);
            });
            db.close();
            try {
                await crypto.subtle.exportKey('jwk', stored.key);
                return false;
            } catch {
                return stored.key.extractable === false;
            }
        }),
        true
    );
    await page.goto(host + '/wall?w=other&c=5&r=1');
    assert.equal(await read(page), pub);
    const fresh = await Promise.all([read(page, 'gallery'), read(second, 'gallery')]);
    assert(fresh[0] === fresh[1] && fresh[0] !== pub);
    await page.goto(host + '/wall?w=lab&c=0&r=0&d=vizzydev');
    await second.goto(host + '/wall?w=lab&c=1&r=0&d=vizzydev');
    assert.notEqual(await read(page), await read(second));
    await page.goto(host + '/controller');
    await page.evaluate(() =>
        localStorage.setItem('vizzy_device_identity_controller_cr__default', '{"v":99}')
    );
    await assert.rejects(read(page, 'controller'));
    await assert.rejects(
        page.evaluate(() => (window as any).id.forgetBrokenIdentity('controller'))
    );
    await page.goto(host + '/gallery');
    const render = async (url: string, token: string) =>
        page.evaluate(({ url, token }) => (window as any).render(url, token), { url, token });
    async function currentFrame() {
        for (let i = 0; i < 100; i++) {
            const f = await (await page.locator('iframe').elementHandle())?.contentFrame();
            if (f) return f;
            await page.waitForTimeout(30);
        }
        throw Error('No iframe found');
    }
    for (const url of [external, host + '/panel']) {
        await render(url, 'first');
        await page.waitForSelector('iframe');
        await page.waitForFunction((url) => document.querySelector('iframe')?.src === url, url);
        const frame = await currentFrame();
        await frame.waitForURL(url);
        await frame.waitForFunction(() => (window as any).received?.[0] === 'first');
        await render(url, 'next');
        await frame.waitForFunction(() => (window as any).received?.[1] === 'next');
        await frame.evaluate(() => location.reload()).catch(() => {});
        await frame.waitForFunction(() => (window as any).received?.[0] === 'next');
        assert.deepEqual(await frame.evaluate(() => (window as any).received), ['next']);
    }
    await render('https://controller.example/redirect', 'must-never-arrive');
    await page.waitForFunction(() => document.querySelector('iframe')?.src.endsWith('/redirect'));
    const frame = await currentFrame();
    await frame.waitForURL(host + '/panel');
    await frame.waitForFunction(() => !!(window as any).received);
    await page.waitForTimeout(250);
    assert.deepEqual(await frame.evaluate(() => (window as any).received), []);
    assert.deepEqual(errors, []);
    console.log(
        'PASS device migration, signing, non-extraction, concurrency, role routing, simulator, downgrade refusal, controller initial grant, renewal, reload and redirected frame rejection'
    );
} finally {
    await browser.close();
}
