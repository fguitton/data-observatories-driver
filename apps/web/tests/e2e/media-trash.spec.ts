import { randomUUID } from 'node:crypto';

import { MongoClient, ObjectId } from 'mongodb';

import { actorStorageState, readHarnessManifest } from '../support/harness';
import { expect, test } from '../support/test';

// Fixture rows go straight into the harness database: Playwright has no in-process gateway.
async function harnessAssets() {
    const uri = new URL(
        process.env.SERVER_DATABASE_URL ??
            'mongodb://localhost:37017/vizzy?replicaSet=rs0&directConnection=true'
    );
    test.skip(!['127.0.0.1', 'localhost'].includes(uri.hostname), 'Requires the local harness');
    const client = await MongoClient.connect(uri.href);
    // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
    return { client, assets: client.db().collection('assets') };
}
const fixture = (name: string, extra: object = {}) => ({
    _id: new ObjectId(),
    projectId: new ObjectId(readHarnessManifest().fixtures.privateProjectId),
    name,
    url: randomUUID().replaceAll('-', '') + '.png',
    size: 2048,
    mimeType: 'image/png',
    createdBy: 'user_editor@example.test',
    createdAt: Date.now(),
    _version: 1,
    ...extra
});

test.describe('an editor', () => {
    test.use({ storageState: actorStorageState('user_editor') });

    // AUT-61: Remove moves a file to Trash at once, and Undo brings it back.
    test('removes a file to Trash and undoes it', async ({ page }) => {
        const { client, assets } = await harnessAssets();
        const row = fixture('trash-' + randomUUID() + '.png');
        try {
            await assets.insertOne(row);
            await page.goto('/quarry/projects/' + String(row.projectId) + '/media');
            const card = page.getByTitle(row.name, { exact: true });
            await expect(card).toBeVisible();
            await page.getByRole('button', { name: 'More actions for ' + row.name }).click();
            await page.getByRole('menuitem', { name: 'Remove' }).click();
            // No "Are you sure": the toast says where it went and offers Undo.
            await expect(page.getByRole('alertdialog')).toHaveCount(0);
            const toast = page
                .locator('[data-sonner-toast]')
                .filter({ hasText: 'Moved to Trash. Restore it from Operations.' });
            await expect(toast).toBeVisible();
            await expect(card).toHaveCount(0);
            expect((await assets.findOne({ _id: row._id }))?.deletedAt).toBeGreaterThan(0);
            await toast.getByRole('button', { name: 'Undo' }).click();
            await expect(page.getByText(row.name + ' is back in Media')).toBeVisible();
            await expect(card).toBeVisible();
            expect((await assets.findOne({ _id: row._id }))?.deletedAt).toBeUndefined();
        } finally {
            await assets.deleteOne({ _id: row._id });
            await client.close();
        }
    });
});

test.describe('an operator', () => {
    test.use({ storageState: actorStorageState('user_operator') });

    // PLT-62: Trash is in Operations; operators restore files and empty it by hand.
    test('restores a file from Trash, and emptying asks with the count', async ({ page }) => {
        const { client, assets } = await harnessAssets();
        const row = fixture('trashed-' + randomUUID() + '.png', {
            deletedAt: Date.now(),
            deletedBy: 'user_editor@example.test'
        });
        try {
            await assets.insertOne(row);
            await page.goto('/admin/trash');
            await expect(page.getByRole('heading', { name: 'Trash', exact: true })).toBeVisible();
            await expect(page.getByRole('cell', { name: row.name, exact: true })).toBeVisible();
            // The page and the confirmation name the same count.
            const total = await page.getByText(/ in Trash\.$|^Showing the /).innerText();
            const [, a, b] = /^(\d+) files? in Trash\.$|of (\d+) files?\.$/.exec(total) ?? [];
            const count = Number(a ?? b);
            expect(count).toBeGreaterThan(0);
            await page.getByRole('button', { name: 'Empty Trash' }).click();
            const confirm = page.getByRole('alertdialog');
            await expect(confirm).toContainText(
                `Delete ${count} ${count === 1 ? 'file' : 'files'} for good?`
            );
            await confirm.getByRole('button', { name: 'Cancel' }).click();
            await expect(confirm).toHaveCount(0);

            await page.getByRole('button', { name: 'Restore ' + row.name }).click();
            await expect(page.getByText(new RegExp(row.name + ' is back in '))).toBeVisible();
            await expect(page.getByRole('cell', { name: row.name, exact: true })).toHaveCount(0);
            expect((await assets.findOne({ _id: row._id }))?.deletedAt).toBeUndefined();
        } finally {
            await assets.deleteOne({ _id: row._id });
            await client.close();
        }
    });
});
