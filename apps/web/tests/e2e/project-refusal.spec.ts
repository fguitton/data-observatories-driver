import { actorStorageState, readHarnessManifest } from '../support/harness';
import { expect, test } from '../support/test';

test.use({ storageState: actorStorageState('user_operator') });

test('a project the person may not open is refused with 404, the same as a missing one', async ({
    page
}) => {
    const { privateProjectId, privateCommitId, privateSlideId } = readHarnessManifest().fixtures;
    for (const path of [
        '/quarry/projects/' + privateProjectId,
        '/quarry/projects/000000000000000000000999',
        `/quarry/editor/${privateProjectId}/${privateCommitId}/${privateSlideId}`
    ]) {
        const response = await page.goto(path);
        expect(response?.status(), path).toBe(404);
        await expect(
            page.getByRole('heading', { name: 'This project isn’t available' })
        ).toBeVisible();
        await expect(page.getByRole('button', { name: 'Back to projects' })).toBeVisible();
        await expect(page.getByText('Something went wrong')).toHaveCount(0);
    }
});

test.describe('an unknown page inside a project the person can open', () => {
    test.use({ storageState: actorStorageState('user_admin') });

    test('says the page does not exist, not that the project is refused', async ({ page }) => {
        const { publicProjectId } = readHarnessManifest().fixtures;
        await page.goto('/quarry/projects/' + publicProjectId + '/no-such-page');
        await expect(page.getByRole('heading', { name: 'This page doesn’t exist' })).toBeVisible();
        await expect(
            page.getByRole('heading', { name: 'This project isn’t available' })
        ).toHaveCount(0);
        await page.getByRole('button', { name: 'Open project overview' }).click();
        await expect(page).toHaveURL(new RegExp('/quarry/projects/' + publicProjectId + '$'));
    });
});
