import { actorStorageState, readHarnessManifest, type HarnessManifest } from '../support/harness';
import { expect, test, type Browser, type Page } from '../support/test';

// Signage schedules (GAL-64, decision 4): which loop plays on which display, and when. An
// operator's schedule plays at once; a loop's owner asks for times in its draft, which wait for an
// operator's approval with the rest of the loop (decision 114).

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

/** A loop with the harness project's released slides, from Studio. Returns its id. */
async function loopWithSlides(page: Page, name: string, wallId: string) {
    await page.goto('/quarry/signage');
    await page.getByRole('button', { name: 'New loop' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'New loop' });
    await dialog.getByLabel('Name').fill(name);
    await expect(dialog.locator(`option[value="${wallId}"]`)).toBeAttached();
    await dialog.getByLabel('Display size').selectOption(wallId);
    await dialog.getByRole('button', { name: 'Create loop' }).click();
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible({ timeout: 20_000 });
    await page
        .getByRole('complementary', { name: 'Released slides' })
        .locator('section')
        .filter({ has: page.getByText('Harness Public Project', { exact: true }) })
        .getByRole('button', { name: 'Add all' })
        .click();
    await saved(page);
    return new URL(page.url()).pathname.split('/').pop()!;
}

const saved = (page: Page) =>
    expect(page.getByText(/^Saved \d\d:\d\d$/)).toBeVisible({ timeout: 10_000 });

/** All day, every day on the wall, from the planner open on `page`. */
async function addAllDay(page: Page) {
    await page.getByRole('button', { name: 'Add a time' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a time' });
    await dialog.getByRole('checkbox', { name: WALL }).check();
    await dialog.getByRole('button', { name: 'Add time' }).click();
    await expect(page.getByRole('list', { name: 'Times' })).toContainText(
        `${WALL}: Every day, all day`
    );
}

async function turnOn(operator: Page) {
    await operator.getByRole('switch').click();
    await operator.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(operator.getByText('Loop saved')).toBeVisible({ timeout: 10_000 });
    await expect(operator.getByRole('switch')).toBeChecked();
}

/** What the wall shows, from its Operations page, which refreshes itself. */
const startedFrom = (operator: Page) =>
    operator
        .locator('div')
        .filter({ has: operator.getByText('Started from', { exact: true }) })
        .last()
        .locator('dd');

async function removeLoop(operator: Page, id: string) {
    try {
        await operator.goto(`/admin/signage/${id}`);
        const on = operator.getByRole('switch');
        if (await on.isChecked()) {
            await on.click();
            await operator.getByRole('button', { name: 'Save', exact: true }).click();
            await expect(operator.getByRole('button', { name: 'Delete' })).toBeEnabled({
                timeout: 10_000
            });
        }
        await operator.getByRole('button', { name: 'Delete' }).click();
        await operator.getByRole('button', { name: 'Delete loop' }).click();
        await operator.waitForURL(/\/admin\/signage$/, { timeout: 10_000 });
    } catch (error) {
        console.warn('Could not remove the loop', id, error);
    }
}

test('an operator’s schedule plays on the display at once (GAL-64)', async ({ browser }) => {
    test.setTimeout(120_000);
    const manifest = readHarnessManifest();
    const wallId = manifest.fixtures.ownershipWallId;
    const operatorContext = await context(browser, manifest, 'user_operator');
    const operator = await operatorContext.newPage();
    const name = `Lobby welcome ${Date.now()}`;
    let id: string | null = null;
    try {
        id = await loopWithSlides(operator, name, wallId);
        await operator.getByRole('button', { name: 'Publish loop' }).click();
        await expect(operator.getByText('Published', { exact: true })).toBeVisible();

        await operator.goto(`/admin/signage/${id}`);
        await turnOn(operator);
        // On, with no time scheduled: it plays nowhere.
        await expect(operator.getByText('Not scheduled on any display yet.')).toBeVisible();
        await operator.goto(`/admin/walls/${wallId}`);
        await expect(startedFrom(operator)).not.toHaveText('Signage loop');

        await operator.goto(`/admin/signage/${id}`);
        await addAllDay(operator);
        await expect(
            operator.getByText('Schedule saved. The displays follow it now.')
        ).toBeVisible();
        // The week shows it today, and the display plays it now.
        const week = operator.getByRole('list', { name: 'Scheduled blocks' }).getByRole('listitem');
        await expect(week).toHaveCount(7);
        await expect(week.first()).toContainText(`${name}00:00–24:00`);
        await expect(
            operator.getByRole('region', { name: 'Playback status' }).getByText('Playing the loop')
        ).toBeVisible({ timeout: 15_000 });
        await operator.goto(`/admin/walls/${wallId}`);
        await expect(startedFrom(operator)).toHaveText('Signage loop', { timeout: 15_000 });

        // Removing the time takes the loop off the display at once.
        await operator.goto(`/admin/signage/${id}`);
        await operator.getByRole('button', { name: `Remove ${WALL}: Every day, all day` }).click();
        await expect(operator.getByText('No times yet. Nothing plays this loop.')).toBeVisible();
        await operator.goto(`/admin/walls/${wallId}`);
        await expect(startedFrom(operator)).toHaveText('Showing nothing', { timeout: 15_000 });
    } finally {
        if (id) await removeLoop(operator, id);
        await operatorContext.close();
    }
});

test('an owner’s times wait for an operator to approve them, asked again if out of date (GAL-64, decision 114)', async ({
    browser
}) => {
    test.setTimeout(120_000);
    const manifest = readHarnessManifest();
    const wallId = manifest.fixtures.ownershipWallId;
    const editorContext = await context(browser, manifest, 'user_editor');
    const operatorContext = await context(browser, manifest, 'user_operator');
    const editor = await editorContext.newPage();
    const operator = await operatorContext.newPage();
    const name = `Open evening ${Date.now()}`;
    let id: string | null = null;
    try {
        id = await loopWithSlides(editor, name, wallId);
        await addAllDay(editor);
        await saved(editor);
        await editor.getByRole('button', { name: 'Publish loop' }).click();
        await expect(editor.getByText('Waiting for Operations')).toBeVisible();

        // Operations start the loop after the owner asked: the request is out of date, so
        // approving it cannot undo that, and the owner asks again on top of it.
        await operator.goto(`/admin/signage/${id}`);
        await turnOn(operator);
        const review = operator.getByRole('region', { name: 'Waiting for you' });
        await expect(review.getByText('Changed since this was asked. Ask again.')).toBeVisible();
        await expect(review.getByRole('button', { name: 'Approve' })).toBeDisabled();
        await editor.reload();
        await expect(editor.getByText('Changed since this was asked. Ask again.')).toBeVisible();
        await editor.getByRole('button', { name: 'Publish loop' }).click();
        await expect(editor.getByText('Waiting for Operations')).toBeVisible();

        // The request names the times; until an operator approves, the loop plays nowhere.
        await operator.reload();
        await expect(review.getByText('Changed since this was asked. Ask again.')).toBeHidden();
        await expect(review.getByRole('list', { name: 'Requested times' })).toHaveText(
            `${WALL}: Every day, all day`
        );
        await expect(operator.getByText('Not scheduled on any display yet.')).toBeVisible();
        await expect(operator.getByText('No times yet. Nothing plays this loop.')).toBeVisible();
        await operator.goto(`/admin/walls/${wallId}`);
        await expect(startedFrom(operator)).not.toHaveText('Signage loop');

        await operator.goto(`/admin/signage/${id}`);
        await review.getByRole('button', { name: 'Approve' }).click();
        await expect(
            operator.getByText('Approved. The displays play it from each slide’s next turn.')
        ).toBeVisible();
        await expect(operator.getByRole('list', { name: 'Times' })).toContainText(
            `${WALL}: Every day, all day`
        );
        await operator.goto(`/admin/walls/${wallId}`);
        await expect(startedFrom(operator)).toHaveText('Signage loop', { timeout: 15_000 });
    } finally {
        if (id) await removeLoop(operator, id);
        await editorContext.close();
        await operatorContext.close();
    }
});
