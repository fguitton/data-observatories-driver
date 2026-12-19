import { MongoClient } from 'mongodb';

import {
    actorStorageState,
    endGalleryPresentation,
    installDeviceIdentity,
    readHarnessManifest,
    type HarnessManifest
} from '../support/harness';
import { expect, test, type Browser } from '../support/test';

const PROJECT = 'Harness Public Project';

async function openDevice(browser: Browser, manifest: HarnessManifest) {
    const context = await browser.newContext({ baseURL: manifest.baseUrl });
    await installDeviceIdentity(context, {
        kind: 'gallery',
        device: manifest.devices.dev_gallery_active,
        wallId: manifest.fixtures.galleryWallId
    });
    const page = await context.newPage();
    const url = `/gallery?l=gallery&w=${manifest.fixtures.galleryWallId}&c=0&r=0`;
    await page.goto(url);
    await expect
        .poll(() =>
            page.evaluate(() =>
                Boolean(
                    (window as Window & { __GALLERY_ENGINE__?: unknown }).__GALLERY_ENGINE__ &&
                    (window as Window & { __GALLERY_STORE__?: unknown }).__GALLERY_STORE__
                )
            )
        )
        .toBe(true);
    await expect
        .poll(() =>
            page.evaluate(
                () =>
                    (
                        window as Window & {
                            __GALLERY_STORE__?: { getState(): { isEnrolledDevice?: boolean } };
                        }
                    ).__GALLERY_STORE__?.getState().isEnrolledDevice === true
            )
        )
        .toBe(true);
    return { page, url };
}

// Final review A and G: a Gallery screen never leaves its wall for the legal notices, its device
// menu opens from the keyboard, and sign-in comes back to the very same screen.
test('a Gallery screen keeps its wall for notices, its menu and sign-in', async ({ browser }) => {
    const manifest = readHarnessManifest();
    const { page, url } = await openDevice(browser, manifest);
    try {
        const footer = page.getByRole('contentinfo');
        await footer.getByRole('button', { name: 'Privacy notice' }).click();
        const notice = page.getByRole('dialog', { name: 'Privacy notice' });
        await expect(notice.getByText('What this app collects')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(notice).toBeHidden();

        await footer.getByRole('button', { name: 'About this screen' }).click();
        await page
            .getByRole('dialog', { name: 'About this screen' })
            .getByRole('button', { name: 'Third-party notices' })
            .click();
        await expect(page.getByRole('dialog', { name: 'Third-party notices' })).toBeVisible();
        await page.keyboard.press('Escape');
        // Focus comes back to the footer once the notice has closed; a key pressed before then
        // would land on About this screen and open it again.
        await expect(footer.getByRole('button', { name: 'About this screen' })).toBeFocused();
        expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(url);

        const wallName = page.getByRole('button', { name: /Press and hold for the screen menu/ });
        for (const key of ['Enter', ' ']) {
            await wallName.focus();
            await page.keyboard.press(key);
            await expect(page.getByRole('menuitem', { name: 'Refresh page' })).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(page.getByRole('menuitem', { name: 'Refresh page' })).toBeHidden();
        }

        await wallName.focus();
        await page.keyboard.press('Enter');
        await page.getByRole('menuitem', { name: 'Sign in' }).click();
        await expect(page).toHaveURL(
            (target) => target.pathname === '/login' && target.searchParams.get('redirect') === url
        );
    } finally {
        await page.context().close();
    }
});

test('a signed-in person sent to sign in goes straight back to the Gallery screen', async ({
    browser
}) => {
    const manifest = readHarnessManifest();
    const context = await browser.newContext({
        baseURL: manifest.baseUrl,
        storageState: actorStorageState('user_editor')
    });
    try {
        const page = await context.newPage();
        const url = `/gallery?l=gallery&w=${manifest.fixtures.galleryWallId}&c=0&r=0`;
        await page.goto('/login?' + new URLSearchParams({ redirect: url }));
        await expect(page).toHaveURL(
            (target) =>
                target.pathname === '/gallery' &&
                target.searchParams.get('l') === 'gallery' &&
                target.searchParams.get('w') === manifest.fixtures.galleryWallId
        );
    } finally {
        await context.close();
    }
});

// Flow review 11: the room Gallery is public. A Studio sign-in that carries over in the same
// browser stays in the device menu and is never shown on the room surface.
test('a room Gallery never shows who is signed in on its surface', async ({ browser }) => {
    const manifest = readHarnessManifest();
    const context = await browser.newContext({
        baseURL: manifest.baseUrl,
        storageState: actorStorageState('user_editor')
    });
    try {
        await installDeviceIdentity(context, {
            kind: 'gallery',
            device: manifest.devices.dev_gallery_active,
            wallId: manifest.fixtures.galleryWallId
        });
        const page = await context.newPage();
        await page.goto(`/gallery?l=gallery&w=${manifest.fixtures.galleryWallId}&c=0&r=0`);
        const wallName = page.getByRole('button', { name: /Press and hold for the screen menu/ });
        await expect(wallName).toBeVisible();
        await wallName.focus();
        await page.keyboard.press('Enter');
        // The device menu still knows the session, so it can be ended from here.
        await expect(page.getByRole('menuitem', { name: 'Sign out' })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('img', { name: /^Signed in as/ })).toHaveCount(0);
    } finally {
        await context.close();
    }
});

// Final review C (decision 75): a tag filter keeps the running presentation's orb.
test('a tag filter keeps the running presentation and its orb', async ({ browser }) => {
    test.setTimeout(90_000);
    const manifest = readHarnessManifest();
    const { page } = await openDevice(browser, manifest);
    try {
        await page.evaluate((wallId) => {
            (
                window as Window & { __GALLERY_ENGINE__?: { unbindWall: (id: string) => void } }
            ).__GALLERY_ENGINE__?.unbindWall(wallId);
        }, manifest.fixtures.galleryWallId);
        await page.getByRole('button', { name: PROJECT }).click();
        await page.getByRole('button', { name: 'Show on display' }).click();
        const controller = page.locator(`iframe[title="Controller for ${PROJECT}"]`);
        await expect(controller).toBeVisible({ timeout: 20_000 });
        await controller.contentFrame().getByRole('button', { name: 'Hide controls' }).click();
        const orb = page.getByRole('button', { name: `Resume ${PROJECT}` });
        await expect(orb).toBeVisible();

        // Flow review 22: the presenting card keeps its title, the ring says it once, whole,
        // and the orb's Presenting pill stays clear of the footer line.
        const card = page.getByRole('button', { name: PROJECT, exact: true });
        const title = card.getByText(PROJECT, { exact: true });
        await expect
            .poll(() =>
                title.evaluate((node) => {
                    const style = getComputedStyle(node);
                    return style.visibility === 'visible' && Number(style.opacity) === 1;
                })
            )
            .toBe(true);
        await expect(orb.locator('textPath')).toHaveText(
            new RegExp(`^(RESUME ${PROJECT.toUpperCase()} • )+$`)
        );
        // Measured once the minimise morph has settled.
        const pill = orb.getByText('Presenting', { exact: true });
        const footer = page.locator('footer').last();
        await expect
            .poll(async () => {
                const [p, f] = [(await pill.boundingBox())!, (await footer.boundingBox())!];
                return f.y - (p.y + p.height);
            })
            .toBeGreaterThanOrEqual(0);

        await page.getByRole('button', { name: 'alpha', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Gallery Alpha 2' })).toBeVisible();
        await expect(orb).toBeVisible();
        await orb.click();
        await expect(controller).toBeVisible();
        await endGalleryPresentation(page);
    } finally {
        await page.context().close();
    }
});

// Final review F: reading the wall's name is public, so an anonymous Gallery writes no denial.
test('an anonymous Gallery reads its wall without an audit denial', async ({ browser }) => {
    // The harness database, as the seed reaches it.
    const uri = new URL(
        process.env.SERVER_DATABASE_URL ??
            'mongodb://localhost:37017/vizzy?replicaSet=rs0&directConnection=true'
    );
    test.skip(
        !['127.0.0.1', 'localhost'].includes(uri.hostname),
        'Requires the local harness database'
    );
    const manifest = readHarnessManifest();
    const userAgent = 'flow-room-anonymous-gallery';
    // No sign-in and no enrolled device: a visitor's desk.
    const context = await browser.newContext({ baseURL: manifest.baseUrl, userAgent });
    const page = await context.newPage();
    await page.goto(`/gallery?l=gallery&w=${manifest.fixtures.galleryWallId}&c=0&r=0`);
    await expect
        .poll(() =>
            page.evaluate(() =>
                Boolean((window as Window & { __GALLERY_STORE__?: unknown }).__GALLERY_STORE__)
            )
        )
        .toBe(true);
    const connection = await MongoClient.connect(uri.href);
    try {
        await expect(page.getByText('Test Gallery Wall').first()).toBeVisible();
        await page.reload();
        await expect(page.getByText('Test Gallery Wall').first()).toBeVisible();
        // Give a client-side read time to land before counting.
        await page.waitForLoadState('networkidle');
        const denials = await connection.db().collection('audits').countDocuments({
            action: 'ACTOR_AUTH_CONTEXT_DENIED',
            'executionContext.userAgent': userAgent
        });
        expect(denials).toBe(0);
    } finally {
        await connection.close();
        await page.context().close();
    }
});

// Flow review 10 (D01): on a 1920 × 1080 room display the cards come three across, with large type.
test('a room Gallery at 1920 × 1080 shows three large cards across', async ({ browser }) => {
    const manifest = readHarnessManifest();
    const { page } = await openDevice(browser, manifest);
    try {
        await page.setViewportSize({ width: 1920, height: 1080 });
        const card = page.getByRole('button', { name: PROJECT, exact: true });
        const title = card.getByText(PROJECT, { exact: true });
        await expect(title).toBeVisible();
        expect(
            await title.evaluate((node) => parseFloat(getComputedStyle(node).fontSize))
        ).toBeGreaterThanOrEqual(22);
        const feed = (await page.getByRole('main').boundingBox())!;
        const box = (await card.boundingBox())!;
        expect(box.width).toBeGreaterThan(feed.width / 3.5);
    } finally {
        await page.context().close();
    }
});

// Flow review 16 (D03): the card opens large in place, with Preview beside Show on display.
test('an opened card is large, with Preview and Show on display', async ({ browser }) => {
    const manifest = readHarnessManifest();
    const { page } = await openDevice(browser, manifest);
    try {
        await page.setViewportSize({ width: 1920, height: 1080 });
        await page.getByRole('button', { name: PROJECT, exact: true }).click();
        const card = page.getByRole('dialog').filter({ hasText: PROJECT });
        const preview = card.getByRole('button', { name: 'Preview' });
        await expect(preview).toBeVisible();
        await expect(card.getByRole('button', { name: 'Show on display' })).toBeVisible();
        await expect
            .poll(async () => (await card.boundingBox())?.width ?? 0)
            .toBeGreaterThanOrEqual(880);
        if (await preview.isEnabled()) {
            await preview.click();
            await expect(card.getByRole('figure', { name: `Preview of ${PROJECT}` })).toBeVisible();
            await expect(preview).toHaveAttribute('aria-pressed', 'true');
        } else {
            await expect(preview).toHaveAccessibleDescription(
                'This presentation has no preview images yet.'
            );
        }
        await card.getByRole('button', { name: 'Close' }).click();
    } finally {
        await page.context().close();
    }
});
