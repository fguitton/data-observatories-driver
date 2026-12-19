import { randomUUID } from 'node:crypto';

import { MongoClient, ObjectId } from 'mongodb';

import { actorStorageState, readHarnessManifest } from '../support/harness';
import { expect, test } from '../support/test';

test.use({ storageState: actorStorageState('user_editor') });

// AUT-54 and AUT-91: a stored failure says why on Media and is listed on the overview.
test('a failed file says why on Media and under Needs attention on the overview', async ({
    page
}) => {
    const uri = new URL(
        process.env.SERVER_DATABASE_URL ??
            'mongodb://localhost:37017/vizzy?replicaSet=rs0&directConnection=true'
    );
    test.skip(!['127.0.0.1', 'localhost'].includes(uri.hostname), 'Requires the local harness');
    const { privateProjectId } = readHarnessManifest().fixtures;
    const name = 'argo-' + randomUUID() + '.nc.mp4';
    const client = await MongoClient.connect(uri.href);
    // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
    const assets = client.db().collection('assets');
    const _id = new ObjectId();
    try {
        // A video whose processing failed in the background, as the result sweep stores it.
        await assets.insertOne({
            _id,
            projectId: new ObjectId(privateProjectId),
            name,
            url: randomUUID().replaceAll('-', '') + '.mp4',
            size: 1024,
            mimeType: 'video/mp4',
            mediaFailure: { code: 'truncated', jobId: null, at: Date.now() },
            createdBy: 'user_editor@example.test',
            createdAt: Date.now(),
            _version: 1
        });
        await page.goto('/quarry/projects/' + privateProjectId);
        const attention = page.getByRole('region', { name: 'Needs attention' });
        await expect(attention).toContainText(
            new RegExp(`\\d+ media files? failed: ${name.replaceAll('.', '\\.')} is truncated\\.`)
        );
        await attention.getByRole('button', { name: 'Review' }).click();
        await expect(page).toHaveURL(/\/media$/);
        await page.getByRole('button', { name: 'More actions for ' + name }).click();
        await page.getByRole('menuitem', { name: 'Why it failed' }).click();
        const detail = page.getByRole('dialog', { name });
        await expect(detail.getByRole('alert')).toContainText('The file is truncated');
        await expect(detail.getByRole('alert')).toContainText(
            'Nothing else is affected. It ends before all of its data. Upload the full file.'
        );
        // Processing the same bytes again cannot help a truncated file.
        await expect(detail.getByRole('button', { name: 'Try again' })).toHaveCount(0);
    } finally {
        await assets.deleteOne({ _id });
        await client.close();
    }
});
