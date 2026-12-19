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
        // The displays play the published loop until an operator approves.
        await expect(
            operator.getByText('No slides yet. The owner adds them in Studio.')
        ).toBeVisible();
        await review.getByRole('button', { name: 'Approve' }).click();
        await expect(
            operator.getByText('Approved. The displays play it from each slide’s next turn.')
        ).toBeVisible();
        await expect(review).toHaveCount(0);
        const playlist = operator.getByRole('list', { name: 'Playlist' }).getByRole('listitem');
        await expect(playlist).toHaveCount(slides);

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
        if (id) {
            await editor.goto(`/quarry/signage/${id}`);
            await editor.getByRole('button', { name: 'Loop actions' }).click();
            await editor.getByRole('menuitem', { name: 'Delete loop…' }).click();
            await editor.getByRole('button', { name: 'Delete loop' }).click();
            await editor
                .waitForURL(/\/quarry\/signage$/, { timeout: 10_000 })
                .catch((error) => console.warn('Could not remove the publishing loop', error));
        }
        await editorContext.close();
        await operatorContext.close();
    }
});
