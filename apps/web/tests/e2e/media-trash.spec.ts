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
const MOVED = 'Moved to Trash. Restore it from this project’s Trash.';
const fixture = (name: string, extra: object = {}) => ({
    _id: new ObjectId(),
    projectId: new ObjectId(readHarnessManifest().fixtures.privateProjectId),
    name,
    url: randomUUID().replaceAll('-', '') + '.png',
    size: 2048,
    // These are catalogue fixtures without backing bytes. Keep them out of the live indexer.
    mediaRetryAt: Date.now() + 3600000,
    mimeType: 'image/png',
    createdBy: 'user_editor@example.test',
    createdAt: Date.now(),
    _version: 1,
    ...extra
});

for (const shared of [true, false])
    test.describe(shared ? 'shared media' : 'project media', () => {
        test.use({ storageState: actorStorageState(shared ? 'user_admin' : 'user_editor') });

        test('reviews usage and replaces ready media in the draft only', async ({ page }) => {
            const { client, assets } = await harnessAssets();
            // oxlint-disable-next-line repo/no-direct-db-collection -- Disposable copy of a harness project.
            const projects = client.db().collection('projects');
            // oxlint-disable-next-line repo/no-direct-db-collection -- Dedicated working copy invisible to other tests.
            const commits = client.db().collection('commits');
            const projectId = new ObjectId();
            const head = new ObjectId();
            const old = fixture('original.png', { public: shared, projectId });
            const next = fixture('replacement.png', { public: shared, projectId });
            const busy = fixture('processing.png', {
                public: shared,
                projectId,
                mediaProcessing: true
            });
            try {
                const copy = await projects.findOne({
                    _id: new ObjectId(readHarnessManifest().fixtures.privateProjectId)
                });
                if (!copy) throw Error('Missing fixture');
                await projects.insertOne({
                    ...copy,
                    _id: projectId,
                    name: 'Review draft ' + projectId,
                    stages: [{ ...copy.stages[0], headCommitId: head }]
                });
                await assets.insertMany([old, next, busy]);
                await commits.insertOne({
                    _id: head,
                    _version: 3,
                    isMutableHead: true,
                    isAutoSave: false,
                    projectId,
                    stageId: 'main',
                    parentId: null,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                    content: {
                        slideSchema: 2,
                        slides: [
                            {
                                id: 'one',
                                name: 'Review slide',
                                order: 0,
                                layers: [
                                    {
                                        type: 'image',
                                        url: '/api/assets/' + old.url,
                                        blurhash: '',
                                        numericId: 1,
                                        config: {
                                            cx: 0,
                                            cy: 0,
                                            zIndex: 1,
                                            width: 64,
                                            height: 40,
                                            visible: true
                                        }
                                    }
                                ]
                            }
                        ]
                    }
                });
                await page.goto(
                    shared ? '/admin/shared-media' : '/quarry/projects/' + projectId + '/media'
                );
                await page
                    .getByRole('button', {
                        name: shared ? 'Actions for original.png' : 'More actions for original.png'
                    })
                    .click();
                await page.getByRole('menuitem', { name: /Usage and replacement/ }).click();
                const dialog = page.getByRole('dialog', { name: 'Usage and replacement' });
                await expect(dialog).toContainText('Review slide');
                await expect(
                    dialog.locator('option').filter({ hasText: busy.name })
                ).toBeDisabled();
                await dialog.getByText(/library storage/).click();
                await expect(dialog).toContainText('Recorded upload sizes');
                await dialog.getByRole('combobox').selectOption(String(next._id));
                await dialog.getByRole('button', { name: 'Replace in drafts' }).click();
                await expect(dialog).toHaveCount(0);
                expect(
                    (await commits.findOne({ _id: head }))?.content.slides[0].layers[0].url
                ).toBe('/api/assets/' + next.url);
                expect(await assets.countDocuments({ projectId, deletedAt: null })).toBe(3);
            } finally {
                await commits.deleteOne({ _id: head });
                await projects.deleteOne({ _id: projectId });
                await assets.deleteMany({ projectId });
                await client.close();
            }
        });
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
            const toast = page.locator('[data-sonner-toast]').filter({ hasText: MOVED });
            await expect(toast).toBeVisible();
            await expect(card).toHaveCount(0);
            expect((await assets.findOne({ _id: row._id }))?.deletedAt).toBeGreaterThan(0);
            await toast.getByRole('button', { name: 'Undo' }).click();
            await expect(page.getByText(row.name + ' is back in Media')).toBeVisible();
            await expect(card).toBeVisible();
            expect((await assets.findOne({ _id: row._id }))?.deletedAt).toBeUndefined();

            // Removed again, it waits in the project's own Trash, with Restore.
            await page.getByRole('button', { name: 'More actions for ' + row.name }).click();
            await page.getByRole('menuitem', { name: 'Remove' }).click();
            await expect(card).toHaveCount(0);
            const folders = page.getByRole('navigation', { name: 'Folders' });
            await folders.getByRole('button', { name: 'Trash', exact: true }).click();
            const trash = page.getByRole('region', { name: 'Trash' });
            await expect(trash).toContainText(row.name);
            await trash.getByRole('button', { name: 'Restore ' + row.name }).click();
            await expect(page.getByText(row.name + ' is back in Media')).toBeVisible();
            await expect(trash.getByText(row.name)).toHaveCount(0);
            await folders.getByRole('button', { name: /^All media/ }).click();
            await expect(card).toBeVisible();
            expect((await assets.findOne({ _id: row._id }))?.deletedAt).toBeUndefined();
        } finally {
            await assets.deleteOne({ _id: row._id });
            await client.close();
        }
    });

    // The editor's Media panel removes the same way, keeps the file on slides, and has the Trash.
    test('removes from the editor’s Media panel and restores from its Trash', async ({ page }) => {
        const { client, assets } = await harnessAssets();
        const row = fixture('panel-trash-' + randomUUID() + '.png');
        const { privateProjectId, privateCommitId, privateSlideId } =
            readHarnessManifest().fixtures;
        try {
            await assets.insertOne(row);
            await page.goto(
                `/quarry/editor/${privateProjectId}/${privateCommitId}/${privateSlideId}`
            );
            await expect(page.getByText('Loading slide...')).toBeHidden();
            await page.getByRole('tab', { name: 'Media' }).click();
            const media = page.getByRole('tabpanel', { name: 'Media' });
            const tile = media.locator('[data-asset-id]').filter({ hasText: row.name });
            await expect(tile).toBeVisible();
            await tile.hover();
            await media.getByRole('button', { name: 'Remove ' + row.name, exact: true }).click();
            // No "Are you sure" dialog: the toast offers Undo.
            await expect(page.getByRole('dialog')).toHaveCount(0);
            await expect(
                page.locator('[data-sonner-toast]').filter({ hasText: MOVED })
            ).toBeVisible();
            await expect(tile).toHaveCount(0);
            const view = media.locator('button[aria-expanded]').first();
            await view.click();
            await media.locator('li').getByRole('button', { name: 'Trash', exact: true }).click();
            const trash = media.getByRole('region', { name: 'Trash' });
            await expect(trash).toContainText(row.name);
            await trash.getByRole('button', { name: 'Restore ' + row.name }).click();
            await expect(trash.getByText(row.name)).toHaveCount(0);
            expect((await assets.findOne({ _id: row._id }))?.deletedAt).toBeUndefined();
        } finally {
            await assets.deleteOne({ _id: row._id });
            await client.close();
        }
    });
});

test.describe('a project viewer', () => {
    test.use({ storageState: actorStorageState('user_viewer') });

    // The project's Trash is for its owners and editors only.
    test('sees no Trash in the project’s Media', async ({ page }) => {
        const { client, assets } = await harnessAssets();
        const row = fixture('viewed-' + randomUUID() + '.png');
        try {
            await assets.insertOne(row);
            await page.goto('/quarry/projects/' + String(row.projectId) + '/media');
            await expect(page.getByTitle(row.name, { exact: true })).toBeVisible();
            const folders = page.getByRole('navigation', { name: 'Folders' });
            await expect(folders.getByRole('button', { name: /^All media/ })).toBeVisible();
            await expect(page.getByRole('button', { name: 'Trash', exact: true })).toHaveCount(0);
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
    // OPS-13, OPS-72: Operations opens on Facility with Content's items under Needs attention,
    // and the rail counts them on Content.
    test('sees failed media and Trash under Needs attention, counted on Content', async ({
        page
    }) => {
        const { client, assets } = await harnessAssets();
        const trashed = fixture('attention-trash-' + randomUUID() + '.png', {
            deletedAt: Date.now() - 3_600_000,
            deletedBy: 'user_editor@example.test'
        });
        const failed = fixture('attention-failed-' + randomUUID() + '.png', {
            mediaFailure: { code: 'unknown', jobId: null, at: Date.now() - 3_600_000 }
        });
        try {
            await assets.insertMany([trashed, failed]);
            await page.goto('/admin');
            await expect(page).toHaveURL(/\/admin\/walls$/);
            const attention = page.getByRole('region', { name: /Needs attention/ });
            const trash = attention.getByRole('listitem').filter({ hasText: / in Trash/ });
            await expect(trash).toContainText(/^.*\d+ files? in Trash/);
            await expect(trash).toContainText('The oldest was removed');
            const failures = attention
                .getByRole('listitem')
                .filter({ hasText: / failed to process/ });
            await expect(failures).toContainText('The oldest failed');
            await expect(
                page
                    .getByRole('navigation', { name: 'Operations' })
                    .getByRole('link', { name: /^Content/ })
                    .getByRole('img', { name: / need attention$/ })
            ).toBeVisible();
            await trash.getByRole('button', { name: 'Review' }).click();
            await expect(page).toHaveURL(/\/admin\/trash$/);
            await expect(page.getByRole('cell', { name: trashed.name, exact: true })).toBeVisible();
        } finally {
            await assets.deleteMany({ _id: { $in: [trashed._id, failed._id] } });
            await client.close();
        }
    });
});
