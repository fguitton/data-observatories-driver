import {
    actorStorageState,
    installDeviceIdentity,
    readHarnessManifest,
    waitForCanvasReady,
    waitForWallBusReady,
    type HarnessManifest
} from '../support/harness';
import { expect, test, type Browser } from '../support/test';

// AUT-43: going live, Studio counts the display's screens as they join, from their real presence.

function context(browser: Browser, manifest: HarnessManifest, storageState?: string) {
    return browser.newContext({
        baseURL: manifest.baseUrl,
        viewport: { width: 1440, height: 900 },
        locale: 'en-GB',
        timezoneId: 'Europe/London',
        reducedMotion: 'reduce',
        ...(storageState ? { storageState } : {})
    });
}

test('Studio counts the screens joining the display it goes live on (AUT-43)', async ({
    browser
}) => {
    test.setTimeout(90_000);
    const manifest = readHarnessManifest();
    const { multiWallId, multiWallProjectId, multiWallCommitId, multiWallSlideId } =
        manifest.fixtures;
    const wallName = 'Test Grid Wall';
    const contexts = [await context(browser, manifest, actorStorageState('user_admin'))];
    /** One of the 2 × 2 display's screens, joining at its position. */
    const join = async (col: number) => {
        const screen = await context(browser, manifest);
        contexts.push(screen);
        await installDeviceIdentity(screen, {
            kind: 'wall',
            col,
            row: 0,
            wallId: multiWallId,
            device: manifest.devices['dev_wall_grid_' + col + '0']
        });
        const page = await screen.newPage();
        await page.goto(`/wall?w=${multiWallId}&c=${col}&r=0`);
        await waitForWallBusReady(page);
    };
    try {
        await join(0);
        const studio = await contexts[0].newPage();
        await studio.goto(
            `/quarry/editor/${multiWallProjectId}/${multiWallCommitId}/${multiWallSlideId}`
        );
        await waitForCanvasReady(studio, '#slate canvas');
        await studio.locator('button[title="Show on display"]').click();
        await studio.getByRole('button', { name: new RegExp(wallName) }).click();
        const live = studio.getByText(`LIVE on ${wallName}`);
        await expect(live).toBeVisible({ timeout: 15_000 });
        await expect(studio.getByText('Connecting · 1 of 4 screens connected')).toBeVisible();

        await join(1);
        await expect(studio.getByText('Connecting · 2 of 4 screens connected')).toBeVisible({
            timeout: 15_000
        });

        await studio.getByRole('button', { name: 'Stop live' }).click();
        await studio.getByRole('alertdialog').getByRole('button', { name: 'Stop live' }).click();
        await expect(live).toBeHidden({ timeout: 15_000 });
    } finally {
        for (const each of contexts) await each.close();
    }
});
