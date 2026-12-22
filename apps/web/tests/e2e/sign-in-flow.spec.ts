import { actorStorageState } from '../support/harness';
import { expect, test, type Page } from '../support/test';

const SEND_CODE = '**/api/auth/email-otp/send-verification-otp';
const CHECK_CODE = '**/api/auth/sign-in/email-otp';

async function refuseOrigin(page: Page, url: string) {
    await page.route(url, (route) =>
        route.fulfill({
            status: 403,
            contentType: 'application/json',
            body: JSON.stringify({ code: 'INVALID_ORIGIN', message: 'Invalid origin' })
        })
    );
}

async function requestCode(page: Page, email: string, path = '/login') {
    await page.goto(path);
    const field = page.getByRole('textbox', { name: 'Email' });
    await expect(field).toBeEditable();
    await field.fill(email);
    await page.getByRole('button', { name: 'Send a sign-in code' }).click();
}

test.describe('sign-in', () => {
    test('the first screen sends the code and the code field takes a pasted code', async ({
        page
    }) => {
        await page.route(SEND_CODE, (route) =>
            route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: '{"success":true}'
            })
        );
        let checked: unknown = null;
        await page.route(CHECK_CODE, async (route) => {
            checked = route.request().postDataJSON();
            await route.fulfill({
                status: 401,
                contentType: 'application/json',
                body: JSON.stringify({ code: 'INVALID_OTP', message: 'Invalid OTP' })
            });
        });

        await requestCode(page, 'flow-check@example.test');
        const code = page.getByRole('textbox', { name: 'Sign-in code' });
        await expect(code).toBeVisible();
        await expect(page.getByRole('button', { name: 'Send a new code' })).toBeVisible();

        // As paste and one-time-code autofill do: the whole code arrives as inserted text.
        await code.focus();
        await page.keyboard.insertText('123456');
        await expect
            .poll(() => checked)
            .toEqual({ email: 'flow-check@example.test', otp: '123456' });
        await expect(page.getByText('That code is wrong or has expired.')).toBeVisible();
        await expect(page.getByText('Invalid OTP')).toHaveCount(0);
    });

    test('an accepted code is checked once and shows no error while the next page loads', async ({
        page
    }) => {
        await page.route(SEND_CODE, (route) =>
            route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: '{"success":true}'
            })
        );
        // As the server does: a code works once, and a second check of it is refused.
        let checks = 0;
        await page.route(CHECK_CODE, (route) => {
            checks += 1;
            return route.fulfill(
                checks === 1
                    ? {
                          status: 200,
                          contentType: 'application/json',
                          body: JSON.stringify({ token: 'session', user: { id: 'user' } })
                      }
                    : {
                          status: 400,
                          contentType: 'application/json',
                          body: JSON.stringify({ code: 'INVALID_OTP', message: 'Invalid OTP' })
                      }
            );
        });
        // The page the sign-in returns to arrives late, so the code form stays on screen meanwhile.
        await page.route('**/quarry/signage', async (route) => {
            await new Promise((resolve) => setTimeout(resolve, 1000));
            await route.fulfill({ status: 200, contentType: 'text/html', body: 'Signed in' });
        });
        // Locators wait for that navigation, so the page itself notes what the form showed.
        await page.addInitScript(() => {
            new MutationObserver(() => {
                const text = document.body?.textContent ?? '';
                for (const shown of ['Signing you in…', 'That code is wrong or has expired.'])
                    if (text.includes(shown)) sessionStorage.setItem(shown, 'shown');
            }).observe(document, { subtree: true, childList: true, characterData: true });
        });

        await requestCode(
            page,
            'flow-check@example.test',
            '/login?redirect=' + encodeURIComponent('/quarry/signage')
        );
        const code = page.getByRole('textbox', { name: 'Sign-in code' });
        await expect(code).toBeVisible();
        await code.focus();
        await page.keyboard.insertText('123456');

        await expect(page).toHaveURL(/\/quarry\/signage$/);
        expect(checks).toBe(1);
        const shown = (text: string) => page.evaluate((key) => sessionStorage.getItem(key), text);
        expect(await shown('Signing you in…')).toBe('shown');
        expect(await shown('That code is wrong or has expired.')).toBeNull();
    });

    test('a refused origin reads in plain words when sending a code', async ({ page }) => {
        await refuseOrigin(page, SEND_CODE);
        await requestCode(page, 'flow-check@example.test');
        await expect(page.getByText("We couldn't send a code. Try again.")).toBeVisible();
        await expect(page.getByText('Invalid origin')).toHaveCount(0);
    });
});

test.describe('sign-out', () => {
    test.use({ storageState: actorStorageState('user_editor') });

    test('a refused sign-out keeps the person signed in without a message', async ({ page }) => {
        await refuseOrigin(page, '**/api/auth/sign-out');
        await page.goto('/quarry');
        const account = page.getByRole('button', { name: /^Account: / });
        await account.click();
        await page.getByRole('menuitem', { name: 'Sign out' }).click();
        const confirm = page.getByRole('alertdialog', { name: 'Sign out?' });
        const confirmButton = confirm.getByRole('button', { name: 'Sign out', exact: true });
        await confirmButton.click();
        await expect(confirm).toBeHidden();

        // Asking again offers Sign out, not Signing out…, only once the refusal was handled.
        await account.click();
        await page.getByRole('menuitem', { name: 'Sign out' }).click();
        await expect(confirmButton).toBeEnabled();
        // A toast raised by the refusal is in the page by now and expires by itself after a few
        // seconds, so count once instead of waiting for none.
        expect(await page.locator('[data-sonner-toast]').count()).toBe(0);
        expect(await page.getByText(/sign you out/i).count()).toBe(0);
        await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(confirm).toBeHidden();
        await expect(account).toBeVisible();
        await expect(page.getByRole('link', { name: 'Sign in' })).toHaveCount(0);
    });
});
