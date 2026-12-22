import { readFileSync } from 'node:fs';

import { actorStorageState } from '../support/harness';
import { expect, test } from '../support/test';

// Where sign-in lands with no page to return to: Operations for administrators and operators,
// the project list for everyone else.
const LANDINGS = [
    ['user_admin', /\/admin\/walls$/],
    ['user_operator', /\/admin\/walls$/],
    ['user_editor', /\/quarry$/],
    ['user_viewer', /\/quarry$/]
] as const;

test('signing in is asked for with the page the person came from (PLT-06)', async ({ page }) => {
    await page.goto('/admin/walls');
    await expect(page).toHaveURL(/\/login\?redirect=(%2F|\/)admin(%2F|\/)walls$/);
});

test.describe('signed in', () => {
    test.use({ storageState: actorStorageState('user_editor') });
    test('sign-in returns to that page, and only to a page of this site', async ({ page }) => {
        await page.goto('/login?redirect=' + encodeURIComponent('/quarry/signage'));
        await expect(page).toHaveURL(/\/quarry\/signage$/);
        await page.goto('/login?redirect=' + encodeURIComponent('//evil.example/quarry'));
        await expect(page).toHaveURL(/localhost:\d+\/quarry$/);
    });
});

for (const [actor, landing] of LANDINGS) {
    test(`the code form lands ${actor} on its own start page`, async ({ page }) => {
        // The code check hands over the seeded session, so the real account decides the landing.
        const { cookies } = JSON.parse(readFileSync(actorStorageState(actor), 'utf8'));
        await page.route('**/api/auth/email-otp/send-verification-otp', (route) =>
            route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: '{"success":true}'
            })
        );
        await page.route('**/api/auth/sign-in/email-otp', async (route) => {
            await page.context().addCookies(cookies);
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ token: 'session', user: { id: actor } })
            });
        });
        await page.goto('/login');
        const field = page.getByRole('textbox', { name: 'Email' });
        await expect(field).toBeEditable();
        await field.fill('landing-check@example.test');
        await page.getByRole('button', { name: 'Send a sign-in code' }).click();
        const code = page.getByRole('textbox', { name: 'Sign-in code' });
        await expect(code).toBeVisible();
        await code.focus();
        await page.keyboard.insertText('123456');
        await expect(page).toHaveURL(landing);
    });

    test.describe(`${actor} already signed in`, () => {
        test.use({ storageState: actorStorageState(actor) });
        test('the sign-in page sends them to their start page', async ({ page }) => {
            await page.goto('/login');
            await expect(page).toHaveURL(landing);
            // An unsafe page to return to falls back to the same start page.
            await page.goto('/login?redirect=' + encodeURIComponent('//evil.example/quarry'));
            await expect(page).toHaveURL(landing);
        });
    });
}

test.describe('administrator with a page to return to', () => {
    test.use({ storageState: actorStorageState('user_admin') });
    test('the page they came from wins over Operations', async ({ page }) => {
        await page.goto('/login?redirect=' + encodeURIComponent('/quarry/signage'));
        await expect(page).toHaveURL(/\/quarry\/signage$/);
    });
});
