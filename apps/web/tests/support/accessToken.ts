import { expect, type Page } from 'playwright/test';

/**
 * Makes a Git access token on Access tokens, as a person does, and returns it (PLT-25). The page
 * shows it once; the caller signs in to Git with the account's email and this token.
 */
export async function makeAccessToken(page: Page, name: string) {
    await page.goto('/account/tokens');
    await page.getByRole('button', { name: 'New token' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'New access token' });
    await dialog.getByLabel('Name').fill(name);
    await dialog.getByRole('button', { name: 'Create token' }).click();
    await expect(page.getByRole('heading', { name: `${name} is ready` })).toBeVisible();
    return page.getByRole('textbox', { name: 'New token' }).inputValue();
}

/** Git's environment for HTTPS with Basic credentials, never prompting or using a helper. */
export function gitEnvironment(email: string, token: string) {
    return {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'http.extraHeader',
        GIT_CONFIG_VALUE_0:
            'Authorization: Basic ' + Buffer.from(email + ':' + token).toString('base64'),
        GIT_CONFIG_KEY_1: 'credential.helper',
        GIT_CONFIG_VALUE_1: ''
    };
}
