import {
    actorStorageState,
    installDeviceIdentity,
    readHarnessManifest,
    waitForCanvasReady,
    waitForWallBusReady,
    type HarnessManifest
} from '../support/harness';
import { expect, test, type Browser, type Page } from '../support/test';

// A signage wall is an operator's to give away (GAL-66, OPS-77): the author confirms the takeover
// (AUT-46), then Studio's request waits in Operations → Signage, where an operator approves or
// declines it. The 30-minute expiry is
// covered by the bus.takeover unit tests.

const WALL = 'Test Ownership Wall';

async function context(
    browser: Browser,
    manifest: HarnessManifest,
    actor: 'user_operator' | 'user_editor'
) {
    return browser.newContext({
        baseURL: manifest.baseUrl,
        storageState: actorStorageState(actor),
        viewport: { width: 1440, height: 900 },
        locale: 'en-GB',
        timezoneId: 'Europe/London',
        reducedMotion: 'reduce'
    });
}

/** The operator's loop on the wall, enabled. Returns its Operations page. */
async function playLoopOnWall(operator: Page, wallId: string, name: string) {
    await operator.goto('/admin/signage');
    await operator.getByRole('button', { name: 'New loop' }).first().click();
    const dialog = operator.getByRole('dialog', { name: 'New loop' });
    await dialog.getByLabel('Name').fill(name);
    await expect(dialog.locator(`option[value="${wallId}"]`)).toBeAttached();
    await dialog.getByLabel('Display size').selectOption(wallId);
    await dialog.getByRole('button', { name: 'Create loop' }).click();
    await operator.waitForURL(/\/quarry\/signage\/[^/]+$/, { timeout: 20_000 });
    const id = new URL(operator.url()).pathname.split('/').pop()!;
    const page = `/admin/signage/${id}`;
    await operator.goto(page);
    // All day, every day on the wall (GAL-64).
    await operator.getByRole('button', { name: 'Add a time' }).click();
    const time = operator.getByRole('dialog', { name: 'Add a time' });
    await time.getByRole('checkbox', { name: new RegExp(WALL) }).check();
    await time.getByRole('button', { name: 'Add time' }).click();
    await expect(operator.getByRole('list', { name: 'Times' })).toContainText(
        `${WALL}: Every day, all day`
    );
    await operator.getByRole('switch').click();
    await operator.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(operator.getByRole('switch')).toBeChecked();
    await expect(operator.getByText('Saving…')).toHaveCount(0, { timeout: 10_000 });
    return page;
}

async function removeLoop(operator: Page, page: string) {
    await operator.goto(page);
    const playing = operator.getByRole('switch');
    if (await playing.isChecked()) {
        await playing.click();
        await operator.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(operator.getByRole('button', { name: 'Delete' })).toBeEnabled({
            timeout: 10_000
        });
    }
    await operator.getByRole('button', { name: 'Delete' }).click();
    await operator.getByRole('button', { name: 'Delete loop' }).click();
    await operator.waitForURL(/\/admin\/signage$/, { timeout: 10_000 });
}

/**
 * Studio asks for the signage wall. The author first confirms the takeover, which names the loop
 * (AUT-46); `confirm: false` cancels there instead, and nobody is asked.
 */
async function askForWall(studio: Page, loopName: string, confirm = true) {
    await studio.locator('button[title="Show on display"]').click();
    const wall = studio.getByRole('button', { name: new RegExp(WALL) });
    await wall.click();
    // No screen of the wall is connected: the picker asks for a second click.
    const takeover = studio.getByRole('alertdialog', { name: `Take over ${WALL}?` });
    const offline = studio.getByText(
        'No screens are connected. Click again to show on this display anyway; it appears when the screens come back.'
    );
    await expect(takeover.or(offline)).toBeVisible({ timeout: 15_000 });
    if (await offline.isVisible()) await wall.click();
    await expect(takeover).toBeVisible({ timeout: 15_000 });
    await expect(takeover).toContainText(
        `The ${loopName} loop is playing there. An operator approves, and your request waits up to 30 minutes. The loop resumes 15 s after you stop.`
    );
    // Nothing waits for an operator until the author confirms.
    await expect(studio.getByText(`Waiting for an operator to approve ${WALL}`)).toHaveCount(0);
    if (!confirm) {
        await takeover.getByRole('button', { name: 'Cancel' }).click();
        await expect(takeover).toBeHidden();
        return;
    }
    await takeover.getByRole('button', { name: 'Ask an operator' }).click();
    await expect(studio.getByText(`Waiting for an operator to approve ${WALL}`)).toBeVisible({
        timeout: 15_000
    });
}

async function request(operator: Page) {
    await operator.goto('/admin/signage');
    const row = operator
        .getByRole('region', { name: 'Requests to present on signage displays' })
        .getByRole('listitem')
        .filter({ hasText: `Editor Test asks to take over ${WALL}` });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).not.toContainText('@');
    return row;
}

test('an operator approves, then declines, Studio on a signage wall (GAL-66, OPS-77)', async ({
    browser
}) => {
    test.setTimeout(120_000);
    const manifest = readHarnessManifest();
    const { ownershipWallId, publicProjectId, publicCommitId, galleryAlternateSlideId } =
        manifest.fixtures;
    const operatorContext = await context(browser, manifest, 'user_operator');
    const studioContext = await context(browser, manifest, 'user_editor');
    // Studio shows itself live only while the wall has a screen connected.
    const wallContext = await browser.newContext({ baseURL: manifest.baseUrl });
    await installDeviceIdentity(wallContext, {
        kind: 'wall',
        device: manifest.devices.dev_wall_ownership,
        wallId: ownershipWallId
    });
    const operator = await operatorContext.newPage();
    let loop: string | null = null;
    const loopName = `Takeover loop ${Date.now()}`;
    try {
        const screen = await wallContext.newPage();
        await screen.goto(`/wall?w=${ownershipWallId}&c=0&r=0`);
        await waitForWallBusReady(screen);
        loop = await playLoopOnWall(operator, ownershipWallId, loopName);

        const studio = await studioContext.newPage();
        await studio.goto(
            `/quarry/editor/${publicProjectId}/${publicCommitId}/${galleryAlternateSlideId}`
        );
        await waitForCanvasReady(studio, '#slate canvas');

        // AUT-46: cancelling the confirmation asks nobody; the operators' queue stays empty.
        await askForWall(studio, loopName, false);
        await operator.goto('/admin/signage');
        await expect(operator.getByText(`Editor Test asks to take over ${WALL}`)).toHaveCount(0);
        await expect(
            operator.getByRole('region', { name: 'Requests to present on signage displays' })
        ).toHaveCount(0);

        // Approve: Studio goes live.
        await askForWall(studio, loopName);
        let row = await request(operator);
        await row.getByRole('button', { name: 'Approve' }).click();
        await expect(
            operator.getByText('Approved. They are now presenting on the display.')
        ).toBeVisible();
        await expect(studio.getByText(`LIVE on ${WALL}`)).toBeVisible({ timeout: 15_000 });
        await expect(
            studio.getByText('An operator approved. Your slides are on the display.').first()
        ).toBeVisible();

        // Studio stops; the loop has the wall again.
        await studio.getByRole('button', { name: 'Stop live' }).click();
        await studio.getByRole('alertdialog').getByRole('button', { name: 'Stop live' }).click();
        await expect(studio.getByText(`LIVE on ${WALL}`)).toBeHidden({ timeout: 15_000 });

        // Decline: the loop plays on and Studio says so.
        await askForWall(studio, loopName);
        row = await request(operator);
        await row.getByRole('button', { name: 'Decline' }).click();
        await expect(operator.getByText('Declined. The loop keeps playing.')).toBeVisible();
        await expect(
            studio.getByText('An operator declined. The loop keeps playing.').first()
        ).toBeVisible({ timeout: 15_000 });
        await expect(studio.getByText(`Not shown on ${WALL}`)).toBeVisible();
        await expect(studio.getByText(`LIVE on ${WALL}`)).toHaveCount(0);
        await expect(
            operator.getByRole('region', { name: 'Requests to present on signage displays' })
        ).toHaveCount(0, {
            timeout: 15_000
        });
    } finally {
        await studioContext.close();
        await wallContext.close();
        // Leave the wall without signage for the specs that follow.
        if (loop)
            await removeLoop(operator, loop).catch((error) =>
                console.warn('Could not remove the takeover loop', error)
            );
        await operatorContext.close();
    }
});

// Decision 112: the Gallery waits for an operator on a signage wall too, as Studio does.
test('an operator declines, then approves, the Gallery on a signage wall, which it cancels and leaves (GAL-66)', async ({
    browser
}) => {
    test.setTimeout(180_000);
    const manifest = readHarnessManifest();
    const { ownershipWallId } = manifest.fixtures;
    const PROJECT = 'Harness Public Project';
    const operatorContext = await context(browser, manifest, 'user_operator');
    const galleryContext = await browser.newContext({
        baseURL: manifest.baseUrl,
        storageState: actorStorageState('user_admin'),
        viewport: { width: 1440, height: 900 },
        locale: 'en-GB',
        timezoneId: 'Europe/London',
        reducedMotion: 'reduce'
    });
    const wallContext = await browser.newContext({ baseURL: manifest.baseUrl });
    await installDeviceIdentity(wallContext, {
        kind: 'wall',
        device: manifest.devices.dev_wall_ownership,
        wallId: ownershipWallId
    });
    const operator = await operatorContext.newPage();
    const gallery = await galleryContext.newPage();
    let loop: string | null = null;
    let presenting = false;
    const loopName = `Gallery takeover loop ${Date.now()}`;
    const waiting = gallery.getByText(
        `Waiting for an operator to approve. The ${loopName} loop keeps playing until then; your request waits up to 30 minutes.`
    );
    const requests = operator.getByRole('region', {
        name: 'Requests to present on signage displays'
    });
    const show = async (button: 'Show on display' | 'Try again') => {
        await gallery.getByRole('button', { name: button }).click();
        await expect(waiting).toBeVisible({ timeout: 15_000 });
        await operator.goto('/admin/signage');
        const row = requests.getByRole('listitem').filter({ hasText: `asks to take over ${WALL}` });
        await expect(row).toBeVisible({ timeout: 15_000 });
        await expect(row).not.toContainText('@');
        return row;
    };
    try {
        const screen = await wallContext.newPage();
        await screen.goto(`/wall?w=${ownershipWallId}&c=0&r=0`);
        await waitForWallBusReady(screen);
        loop = await playLoopOnWall(operator, ownershipWallId, loopName);

        await gallery.goto(`/gallery?w=${ownershipWallId}&c=0&r=0`);
        await expect
            .poll(() =>
                gallery.evaluate(() =>
                    Boolean((window as Window & { __GALLERY_STORE__?: unknown }).__GALLERY_STORE__)
                )
            )
            .toBe(true);
        await gallery.getByRole('button', { name: PROJECT, exact: true }).click();

        // Decline: nothing changes, and the Gallery says an operator decided.
        let row = await show('Show on display');
        await row.getByRole('button', { name: 'Decline' }).click();
        await expect(
            gallery.getByText(
                'Nothing changed, because an operator declined. The loop keeps playing.'
            )
        ).toBeVisible({ timeout: 15_000 });
        await expect(waiting).toBeHidden();

        // Cancel request: the request leaves Operations and the Gallery says it was cancelled.
        await show('Try again');
        await gallery.getByRole('button', { name: 'Cancel request' }).click();
        await expect(
            gallery.getByText('Nothing changed, because you cancelled the request.')
        ).toBeVisible({ timeout: 15_000 });
        await expect(waiting).toBeHidden();
        await operator.reload();
        await expect(requests).toHaveCount(0, { timeout: 15_000 });

        // Approve: asked again from the refusal, the Gallery presents on the display.
        row = await show('Try again');
        await row.getByRole('button', { name: 'Approve' }).click();
        await expect(
            operator.getByText('Approved. They are now presenting on the display.')
        ).toBeVisible();
        presenting = true;
        await expect(gallery.locator(`iframe[title="Controller for ${PROJECT}"]`)).toBeVisible({
            timeout: 20_000
        });
        await expect(waiting).toBeHidden();

        // The Gallery goes away: past the reconnect grace the loop takes the display back.
        await operator.goto(loop);
        // The loop plays on this one display, so its status is the only one on the page.
        await expect(
            operator.getByText('Waiting for a presentation to end', { exact: true })
        ).toBeVisible({
            timeout: 15_000
        });
        await gallery.close();
        await expect(async () => {
            await operator.reload();
            await expect(operator.getByText('Playing the loop', { exact: true })).toBeVisible({
                timeout: 1_000
            });
        }).toPass({ timeout: 60_000 });
        presenting = false;
        const admin = await galleryContext.newPage();
        await admin.goto('/admin/audit?resource=wall');
        await admin
            .getByRole('combobox', { name: 'Outcome', exact: true, disabled: false })
            .selectOption('success');
        await expect(
            admin
                .getByRole('listitem')
                .filter({ hasText: 'The Gallery left, so the signage loop took the display back' })
                .first()
        ).toBeVisible({ timeout: 15_000 });
    } finally {
        if (presenting && !gallery.isClosed())
            await gallery
                .evaluate((wallId) => {
                    (
                        window as Window & {
                            __GALLERY_ENGINE__?: { unbindWall: (id: string) => void };
                        }
                    ).__GALLERY_ENGINE__?.unbindWall(wallId);
                }, ownershipWallId)
                .catch(() => undefined);
        await galleryContext.close();
        await wallContext.close();
        if (loop)
            await removeLoop(operator, loop).catch((error) =>
                console.warn('Could not remove the takeover loop', error)
            );
        await operatorContext.close();
    }
});
