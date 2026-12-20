import { expect, test } from '../support/test';

test('public homepage loads', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('body')).toBeVisible();
});

// Decision 80: the landing says *Touch to open projects*, and keeps the footer (decision 70).
test('the landing offers Touch to open projects and keeps the footer', async ({ page }) => {
    await page.goto('/');
    await expect(
        page.getByRole('button', { name: 'Touch to open projects', exact: true })
    ).toBeVisible();
    await expect(page.getByRole('contentinfo')).toBeVisible();
});
