import { actorStorageState } from '../support/harness';
import { expect, test, type Page } from '../support/test';

// Decision 111 (PLT-01): an address on an allowed domain gets an account when it first signs in;
// anyone else signs in only once an operator or administrator has added them. Administrators keep
// the list in Settings. The harness allows the actors' domain, test.local (seed.mjs).
const NOT_ADDED = 'This address can’t sign in to Vizzy yet. Ask an operator to add you.';

async function requestCode(page: Page, email: string) {
    await page.goto('/login');
    const field = page.getByRole('textbox', { name: 'Email' });
    await expect(field).toBeEditable();
    await field.fill(email);
    await page.getByRole('button', { name: 'Send a sign-in code' }).click();
}

test.describe('an address that is not allowed', () => {
    test('is told to ask an operator and gets no code', async ({ page, harnessDatabase }) => {
        const email = `stranger-${Date.now()}@elsewhere.example`;
        await requestCode(page, email);
        await expect(page.getByText(NOT_ADDED)).toBeVisible();
        await expect(page.getByRole('textbox', { name: 'Sign-in code' })).toHaveCount(0);
        // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
        expect(await harnessDatabase.collection('user').countDocuments({ email })).toBe(0);
    });
});

test.describe('an operator adds a person', () => {
    test.use({ storageState: actorStorageState('user_operator') });

    test('who then gets past the refusal', async ({ page, browser }) => {
        const email = `visitor-${Date.now()}@elsewhere.example`;
        await page.goto('/admin/publishers');
        await page.getByRole('button', { name: 'Add a person' }).click();
        const dialog = page.getByRole('dialog', { name: 'Add a person' });
        await dialog.getByRole('textbox', { name: 'Email' }).fill(email);
        await dialog.getByRole('button', { name: 'Add', exact: true }).click();
        await expect(page.getByText(`${email} can sign in now`)).toBeVisible();
        await expect(dialog).toBeHidden();

        const visitor = await browser.newContext({ storageState: { cookies: [], origins: [] } });
        try {
            const signIn = await visitor.newPage();
            await requestCode(signIn, email);
            await expect(signIn.getByRole('textbox', { name: 'Sign-in code' })).toBeVisible();
            await expect(signIn.getByText(NOT_ADDED)).toHaveCount(0);
        } finally {
            await visitor.close();
        }
    });

    test('cannot open the allowed domains', async ({ page }) => {
        await page.goto('/admin/settings/sign-in');
        await expect(page).toHaveURL(/\/admin\/walls\/?$/);
    });
});

test.describe('the allowed domains', () => {
    test.use({ storageState: actorStorageState('user_admin') });

    test('are in Settings for administrators', async ({ page }) => {
        await page.goto('/admin/settings');
        const rail = page.getByRole('navigation', { name: 'Operations' });
        await rail.getByRole('link', { name: 'Sign-in' }).click();
        await expect(page.getByRole('heading', { name: 'Sign-in', exact: true })).toBeVisible();
        await expect(page.getByRole('textbox', { name: 'Allowed domains' })).toHaveValue(
            'test.local'
        );
    });
});
