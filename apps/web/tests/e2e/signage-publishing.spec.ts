import { actorStorageState, readHarnessManifest, type HarnessManifest } from '../support/harness';
import { expect, test, type Browser, type Page } from '../support/test';

// A loop has a draft and a published state (GAL-63, AUT-96): the owner's editor saves the draft,
// Publish loop sends it to Operations, and the displays play what an operator approved.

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

async function newLoop(page: Page, name: string, wallId: string) {
    await page.goto('/quarry/signage');
    await page.getByRole('button', { name: 'New loop' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'New loop' });
    await dialog.getByLabel('Name').fill(name);
    await expect(dialog.locator(`option[value="${wallId}"]`)).toBeAttached();
    await dialog.getByLabel('Display size').selectOption(wallId);
    await dialog.getByRole('button', { name: 'Create loop' }).click();
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible({ timeout: 20_000 });
    return new URL(page.url()).pathname.split('/').pop()!;
}

async function deleteLoop(page: Page, id: string) {
    try {
        await page.goto(`/quarry/signage/${id}`);
        await page.getByRole('button', { name: 'Loop actions' }).click();
        await page.getByRole('menuitem', { name: 'Delete loop…' }).click();
        await page.getByRole('button', { name: 'Delete loop' }).click();
        await page.waitForURL(/\/quarry\/signage$/, { timeout: 10_000 });
    } catch (error) {
        console.warn('Could not remove the loop', id, error);
    }
}

const saved = (page: Page) =>
    expect(page.getByText(/^Saved \d\d:\d\d$/)).toBeVisible({ timeout: 10_000 });

test('an owner publishes a loop and the displays play it once an operator approves (GAL-63)', async ({
    browser
}) => {
    test.setTimeout(120_000);
    const manifest = readHarnessManifest();
    const editorContext = await context(browser, manifest, 'user_editor');
    const operatorContext = await context(browser, manifest, 'user_operator');
    const editor = await editorContext.newPage();
    const operator = await operatorContext.newPage();
    let id: string | null = null;
    try {
        id = await newLoop(editor, `Open evening ${Date.now()}`, manifest.fixtures.ownershipWallId);
        const publish = editor.getByRole('button', { name: 'Publish loop' });
        await expect(publish).toBeDisabled();
        await expect(publish).toHaveAccessibleDescription('Add a slide to publish');

        await editor
            .getByRole('complementary', { name: 'Released slides' })
            .locator('section')
            .filter({ has: editor.getByText('Harness Public Project', { exact: true }) })
            .getByRole('button', { name: 'Add all' })
            .click();
        await saved(editor);
        const slides = await editor.getByRole('button', { name: /^Actions for / }).count();
        expect(slides).toBeGreaterThan(1);
        // The pause between slides is part of the draft too.
        await editor.getByLabel('Pause between slides (seconds)').fill('2');
        await saved(editor);
        const pause = 'A 2 s pause between slides, keeping the last slide.';

        // Saving wrote only the draft: Operations sees nothing on the displays yet.
        await operator.goto(`/admin/signage/${id}`);
        await expect(
            operator.getByText('No slides yet. The owner adds them in Studio.')
        ).toBeVisible();
        await expect(operator.getByRole('heading', { name: 'Waiting for you' })).toHaveCount(0);

        await publish.click();
        await expect(editor.getByText('Waiting for Operations')).toBeVisible();
        await expect(publish).toHaveCount(0);

        await operator.reload();
        const review = operator.getByRole('region', { name: 'Waiting for you' });
        await expect(
            review.getByRole('list', { name: 'Published by the owner' }).getByRole('listitem')
        ).toHaveCount(slides);
        await expect(review.getByText(pause)).toBeVisible();
        // The displays play the published loop until an operator approves.
        await expect(
            operator.getByText('No slides yet. The owner adds them in Studio.')
        ).toBeVisible();
        await expect(operator.getByText('No pause between slides.')).toBeVisible();

        // Operations declines, saying why; the owner keeps the draft and publishes again.
        await review.getByRole('button', { name: 'Decline…' }).click();
        const decline = operator.getByRole('dialog', { name: 'Decline this loop' });
        await decline.getByLabel('Reason (optional)').fill('Use the evening slides');
        await decline.getByRole('button', { name: 'Decline', exact: true }).click();
        await expect(
            operator.getByText('Declined. The displays keep playing the published loop.')
        ).toBeVisible();
        await expect(review).toHaveCount(0);
        await editor.reload();
        await expect(
            editor.getByText(
                'Operations declined this loop: Use the evening slides Your draft is kept. Change it and publish again.'
            )
        ).toBeVisible();
        await expect(editor.getByRole('button', { name: /^Actions for / })).toHaveCount(slides);
        await editor.getByRole('button', { name: 'Publish loop' }).click();
        await expect(editor.getByText('Waiting for Operations')).toBeVisible();
        await expect(
            editor.getByText('Operations declined this loop', { exact: false })
        ).toHaveCount(0);

        await operator.reload();
        await review.getByRole('button', { name: 'Approve' }).click();
        await expect(
            operator.getByText('Approved. The displays play it from each slide’s next turn.')
        ).toBeVisible();
        await expect(review).toHaveCount(0);
        const playlist = operator.getByRole('list', { name: 'Playlist' }).getByRole('listitem');
        await expect(playlist).toHaveCount(slides);
        await expect(operator.getByText(pause)).toBeVisible();

        await editor.reload();
        await expect(editor.getByText('Published', { exact: true })).toBeVisible();

        // A later edit is a draft again; the displays play on what was approved.
        await editor
            .getByRole('button', { name: /^Actions for / })
            .first()
            .click();
        await editor.getByRole('menuitem', { name: 'Remove' }).click();
        await saved(editor);
        await expect(editor.getByRole('button', { name: 'Publish loop' })).toBeEnabled();
        await operator.reload();
        await expect(playlist).toHaveCount(slides);
    } finally {
        if (id) await deleteLoop(editor, id);
        await editorContext.close();
        await operatorContext.close();
    }
});

test('the owner sees an overlap and an empty loop where it is scheduled, and cannot publish the overlap (GAL-65, AUT-97)', async ({
    browser
}) => {
    test.setTimeout(120_000);
    const manifest = readHarnessManifest();
    const wallId = manifest.fixtures.ownershipWallId;
    const wall = 'Test Ownership Wall';
    const editorContext = await context(browser, manifest, 'user_editor');
    const operatorContext = await context(browser, manifest, 'user_operator');
    const editor = await editorContext.newPage();
    const operator = await operatorContext.newPage();
    const welcome = `Welcome ${Date.now()}`;
    const evening = `Open evening ${Date.now()}`;
    let welcomeId: string | null = null;
    let eveningId: string | null = null;
    try {
        welcomeId = await newLoop(editor, welcome, wallId);
        eveningId = await newLoop(editor, evening, wallId);
        const notices = editor.getByRole('list', { name: 'Notices' });
        // With no times, an empty loop darkens nothing and overlaps nothing.
        await expect(notices).toHaveCount(0);

        // Operations plays the Welcome loop on the wall all day, every day.
        await operator.goto(`/admin/signage/${welcomeId}`);
        await operator.getByRole('button', { name: 'Add a time' }).click();
        const all = operator.getByRole('dialog', { name: 'Add a time' });
        await all.getByRole('checkbox', { name: wall }).check();
        await all.getByRole('button', { name: 'Add time' }).click();
        await expect(
            operator.getByText('Schedule saved. The displays follow it now.')
        ).toBeVisible();
        await operator.getByRole('switch').click();
        await operator.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(operator.getByText('Loop saved')).toBeVisible({ timeout: 10_000 });

        // The owner asks for Thursday evening on the same wall.
        await editor.reload();
        await editor.getByRole('button', { name: 'Add a time' }).click();
        const thursday = editor.getByRole('dialog', { name: 'Add a time' });
        await thursday.getByRole('checkbox', { name: wall }).check();
        for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Friday', 'Saturday', 'Sunday'])
            await thursday.getByRole('checkbox', { name: day }).uncheck();
        await thursday.getByLabel('From').fill('17:00');
        await thursday.getByLabel('To').fill('21:30');
        await thursday.getByRole('button', { name: 'Add time' }).click();
        await saved(editor);
        await expect(editor.getByRole('list', { name: 'Times' })).toContainText(
            `${wall}: Thursday, 17:00–21:30`
        );
        await expect(notices.getByRole('listitem')).toHaveText([
            `Overlap${wall}, Thursday, 17:00–21:30, with ${welcome}. Choose other times: overlapping times cannot play.`,
            `Empty loop${wall} would go dark.`
        ]);
        // The week shows where the two would meet.
        await expect(
            editor
                .getByRole('list', { name: 'Scheduled blocks' })
                .getByRole('listitem')
                .filter({ hasText: /^Thursday/ })
        ).toContainText([
            `${welcome}00:00–17:00`,
            `${evening} and ${welcome} overlap17:00–21:30`,
            `${welcome}21:30–24:00`
        ]);

        await editor
            .getByRole('complementary', { name: 'Released slides' })
            .locator('section')
            .filter({ has: editor.getByText('Harness Public Project', { exact: true }) })
            .getByRole('button', { name: 'Add all' })
            .click();
        await expect(notices.getByRole('listitem')).toHaveText([
            `Overlap${wall}, Thursday, 17:00–21:30, with ${welcome}. Choose other times: overlapping times cannot play.`
        ]);
        // Publishing them is refused, naming the loop, the display and the times.
        await saved(editor);
        await editor.getByRole('button', { name: 'Publish loop' }).click();
        await expect(
            editor.getByText(
                `${welcome} plays on ${wall} at the same time: Thursday, 17:00–21:30. Choose other times.`
            )
        ).toBeVisible();
        await editor.reload();
        await expect(editor.getByRole('button', { name: 'Publish loop' })).toBeEnabled();
    } finally {
        if (welcomeId) {
            await operator.goto(`/admin/signage/${welcomeId}`);
            const on = operator.getByRole('switch');
            if (await on.isChecked().catch(() => false)) {
                await on.click();
                await operator.getByRole('button', { name: 'Save', exact: true }).click();
                await expect(operator.getByText('Loop saved')).toBeVisible({ timeout: 10_000 });
            }
            await deleteLoop(editor, welcomeId);
        }
        if (eveningId) await deleteLoop(editor, eveningId);
        await editorContext.close();
        await operatorContext.close();
    }
});
