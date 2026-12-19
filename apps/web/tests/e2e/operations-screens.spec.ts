import {
    actorStorageState,
    installDeviceIdentity,
    readHarnessManifest,
    waitForWallBusReady,
    type HarnessManifest
} from '../support/harness';
import { expect, test, type Browser, type Page } from '../support/test';

// A03: an operator picks a screen of a display and acts on it with Vizzy's own actions (OPS-18).
// Screens 1 and 2 of the seeded 2 × 2 operations display are open; screens 3 and 4 are not.

const WALL = 'Test Operations Wall';

async function openScreens(browser: Browser, manifest: HarnessManifest) {
    const wallId = manifest.fixtures.operationsWallId;
    const context = await browser.newContext({
        baseURL: manifest.baseUrl,
        viewport: { width: 960, height: 540 },
        reducedMotion: 'reduce'
    });
    const screens: Page[] = [];
    for (const [col, key] of [
        [0, 'dev_wall_operations_00'],
        [1, 'dev_wall_operations_10']
    ] as const) {
        await installDeviceIdentity(context, {
            kind: 'wall',
            device: manifest.devices[key]!,
            wallId,
            col,
            row: 0
        });
        const screen = await context.newPage();
        await screen.goto(`/wall?w=${wallId}&c=${col}&r=0`);
        await waitForWallBusReady(screen);
        // Gone once the page reloads.
        await screen.evaluate(() => ((window as { stayed?: boolean }).stayed = true));
        screens.push(screen);
    }
    return { context, screens };
}

const stayed = (screen: Page) => screen.evaluate(() => !!(window as { stayed?: boolean }).stayed);

test.describe('screens of a display in Operations', () => {
    test.use({ storageState: actorStorageState('user_operator') });

    test('reloads one screen after saying what the room sees, and checks it rejoined (OPS-20)', async ({
        browser,
        page
    }) => {
        test.setTimeout(90_000);
        const manifest = readHarnessManifest();
        const { context, screens } = await openScreens(browser, manifest);
        try {
            await page.goto(`/admin/walls/${manifest.fixtures.operationsWallId}`);
            const map = page.getByRole('region', { name: 'Screens' });
            const first = map.getByRole('button', { name: 'Screen 1, connected' });
            await expect(first).toBeVisible({ timeout: 20_000 });

            // A screen that is not connected can't be reloaded: Vizzy can't reach it.
            await map.getByRole('button', { name: 'Screen 3, not connected' }).click();
            const panel = page.getByRole('region', { name: 'Screen 3' });
            await expect(panel).toContainText(`Column 1, row 2 of ${WALL}`);
            await expect(panel).toContainText('Not connected');
            await expect(panel.getByRole('button', { name: 'Reload screen' })).toHaveCount(0);

            // Picking a screen shows it; it does not reload it.
            await first.click();
            const one = page.getByRole('region', { name: 'Screen 1' });
            await expect(one).toContainText(`Column 1, row 1 of ${WALL}`);
            await expect(first).toHaveAttribute('aria-pressed', 'true');
            expect(await stayed(screens[0]!)).toBe(true);

            await one.getByRole('button', { name: 'Reload screen' }).click();
            const confirm = page.getByRole('alertdialog', { name: 'Reload screen 1?' });
            await expect(confirm).toContainText(
                'Screen 1 goes dark for a few seconds while its page reloads, then rejoins what the display shows. The other connected screen keeps showing.'
            );
            await confirm.getByRole('button', { name: 'Reload screen' }).click();

            await expect(
                page.getByRole('status').filter({ hasText: 'Screen 1 rejoined.' })
            ).toBeVisible({ timeout: 30_000 });
            expect(await stayed(screens[0]!)).toBe(false);
            expect(await stayed(screens[1]!)).toBe(true);
        } finally {
            await context.close();
        }
    });
    test('shows each screen its number and names the screens that did not reply (OPS-19)', async ({
        browser,
        page
    }) => {
        test.setTimeout(60_000);
        const manifest = readHarnessManifest();
        const { context, screens } = await openScreens(browser, manifest);
        try {
            await page.goto(`/admin/walls/${manifest.fixtures.operationsWallId}`);
            await expect(page.getByRole('button', { name: 'Screen 2, connected' })).toBeVisible({
                timeout: 20_000
            });
            // Nothing shows on the display, so the room is not asked first.
            await page.getByRole('button', { name: 'Identify screens' }).click();
            await expect(
                page.getByRole('status').filter({
                    hasText: `${WALL}’s screens show their numbers for 30 s. Screens 3 and 4 did not reply.`
                })
            ).toBeVisible();
            await expect(
                screens[0]!.getByRole('status', { name: 'Screen 1, column 1, row 1' })
            ).toBeVisible();
            await expect(
                screens[1]!.getByRole('status', { name: 'Screen 2, column 2, row 1' })
            ).toBeVisible();
            // Identify only shows numbers: neither page reloaded.
            expect(await stayed(screens[0]!)).toBe(true);

            await page.getByRole('button', { name: 'Stop identifying' }).click();
            await expect(screens[0]!.getByRole('status', { name: /^Screen 1,/ })).toHaveCount(0);
            await expect(screens[1]!.getByRole('status', { name: /^Screen 2,/ })).toHaveCount(0);
            await expect(page.getByRole('button', { name: 'Identify screens' })).toBeVisible();
        } finally {
            await context.close();
        }
    });
    test('marks a screen that is not connected as reported until it connects again (OPS-28)', async ({
        browser,
        page
    }) => {
        test.setTimeout(60_000);
        const manifest = readHarnessManifest();
        const wallId = manifest.fixtures.operationsWallId;
        await page.goto(`/admin/walls/${wallId}`);
        const map = page.getByRole('region', { name: 'Screens' });
        await map.getByRole('button', { name: /^Screen 3, not connected/ }).click();
        const panel = page.getByRole('region', { name: 'Screen 3' });
        await panel.getByRole('button', { name: 'Mark as reported' }).click();
        const dialog = page.getByRole('dialog', { name: 'Mark screen 3 as reported' });
        await expect(dialog).toContainText('Vizzy sends nothing.');
        await dialog.getByRole('textbox', { name: 'Reference' }).fill('FM-20418');
        await dialog.getByRole('button', { name: 'Mark as reported' }).click();
        await expect(dialog).toBeHidden();
        await expect(panel).toContainText('Reported to the facility team by');
        await expect(panel).toContainText('Reference FM-20418.');
        await expect(
            map.getByRole('button', { name: 'Screen 3, not connected, reported' })
        ).toBeVisible();

        // A page connects at screen 3's position: the screen is back, so the report ends.
        const context = await browser.newContext({ baseURL: manifest.baseUrl });
        try {
            await installDeviceIdentity(context, {
                kind: 'wall',
                device: manifest.devices.dev_wall_operations_00!,
                wallId,
                col: 0,
                row: 1
            });
            const screen = await context.newPage();
            await screen.goto(`/wall?w=${wallId}&c=0&r=1`);
            await waitForWallBusReady(screen);
            await expect(map.getByRole('button', { name: 'Screen 3, connected' })).toBeVisible({
                timeout: 20_000
            });
        } finally {
            await context.close();
        }
        await expect(map.getByRole('button', { name: 'Screen 3, not connected' })).toBeVisible({
            timeout: 20_000
        });
        await expect(panel).not.toContainText('Reported to the facility team');
    });
    test('Facility draws the screens that are not connected and says so in the row (OPS-17)', async ({
        browser,
        page
    }) => {
        test.setTimeout(60_000);
        const manifest = readHarnessManifest();
        const { context } = await openScreens(browser, manifest);
        try {
            await page.goto('/admin/walls');
            await page.getByPlaceholder('Search displays or what they show').fill(WALL);
            const row = page
                .getByRole('region', { name: 'Displays' })
                .getByRole('listitem')
                .filter({ hasText: WALL });
            await expect(
                row.getByRole('img', { name: '2 by 2 screens, 2 not connected' })
            ).toBeVisible({ timeout: 20_000 });
            await expect(row).toContainText('2 screens not connected.');
            await expect(row).toContainText('2 of 4 connected');
        } finally {
            await context.close();
        }
    });
});
