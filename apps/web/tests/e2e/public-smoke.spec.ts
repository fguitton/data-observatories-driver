import { expect, test } from '../support/test';

test('public homepage loads', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('body')).toBeVisible();
});

// Flow review 37: the landing says what the button does in two words, and nothing else.
test('the landing offers Step inside and no credits footer', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Step inside', exact: true })).toBeVisible();
    await expect(page.getByText('Touch to open projects')).toHaveCount(0);
    await expect(page.getByRole('contentinfo')).toHaveCount(0);
});
