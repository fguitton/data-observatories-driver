import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { MongoClient, ObjectId } from 'mongodb';

import { actorStorageState, readHarnessManifest } from '../support/harness';
import { expect, test, type Page } from '../support/test';

test.use({ storageState: actorStorageState('user_editor') });

const cut = (bytes: Buffer) => bytes.subarray(0, Math.floor(bytes.length * 0.6));

async function uploadInMedia(page: Page, file: { name: string; mimeType: string; buffer: Buffer }) {
    const { privateProjectId } = readHarnessManifest().fixtures;
    await page.goto('/quarry/projects/' + privateProjectId + '/media');
    await page.getByRole('button', { name: 'Upload', exact: true }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Upload media' });
    await expect(dialog.getByAltText('Code for uploading from a phone')).toBeVisible();
    await dialog.locator('input[type=file]').setInputFiles(file);
    return dialog;
}

// AUT-55: a file cut short arrives, fails its check, and stays in Media saying why.
test('an image cut short stays in Media as truncated, with Remove and no Try again', async ({
    page
}) => {
    const name = 'cut-' + randomUUID() + '.png';
    const png = readFileSync(resolve(process.cwd(), 'apps/web/public/favicon-96x96.png'));
    const dialog = await uploadInMedia(page, {
        name,
        mimeType: 'image/png',
        buffer: cut(png)
    });
    await expect(dialog.getByRole('listitem').filter({ hasText: name })).toContainText(
        'The file is truncated',
        { timeout: 45_000 }
    );
    await expect(page.getByText(name + ': The file is truncated', { exact: true })).toBeVisible();
    await expect(
        page.getByText(
            'Nothing else is affected. It ends before all of its data. Upload the full file.'
        )
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Media', exact: true })).toBeVisible();
    await expect(page.getByTitle(name, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'More actions for ' + name }).click();
    // Processing the same bytes again cannot help a truncated file.
    await expect(page.getByRole('menuitem', { name: 'Try again' })).toHaveCount(0);
    await page.getByRole('menuitem', { name: 'Why it failed' }).click();
    const detail = page.getByRole('dialog', { name });
    await expect(detail.getByRole('alert')).toContainText('The file is truncated');
    await expect(detail.getByRole('button', { name: 'Try again' })).toHaveCount(0);
    await expect(detail.getByRole('button', { name: 'Remove' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'More actions for ' + name }).click();
    await page.getByRole('menuitem', { name: 'Remove' }).click();
    await expect(
        page.getByText('Moved to Trash. Restore it from this project’s Trash.')
    ).toBeVisible();
    await expect(page.getByTitle(name, { exact: true })).toHaveCount(0);
});

// A file that can never work is refused with its plain reason, on the sheet and on the phone page.
test('an unsupported file is refused with its reason, on the sheet and from a phone', async ({
    page
}) => {
    // The browser labels it an image, so only the server can tell it isn't one.
    const text = (name: string) => ({
        name,
        mimeType: 'image/png',
        buffer: Buffer.from('not an image or a video')
    });
    // The sheet's own upload carries the phone link's token in its tus metadata.
    const tokens: string[] = [];
    page.on('request', (request) => {
        const meta = request.headers()['upload-metadata'];
        const token = meta && /(?:^|,)uploadToken ([^,]+)/.exec(meta)?.[1];
        if (token) tokens.push(Buffer.from(token, 'base64').toString());
    });
    const sheetName = 'notes-' + randomUUID() + '.txt';
    const dialog = await uploadInMedia(page, text(sheetName));
    const row = dialog.getByRole('listitem').filter({ hasText: sheetName });
    await expect(row).toContainText('This file type isn’t supported', { timeout: 45_000 });
    await expect(
        page.getByText(sheetName + ': This file type isn’t supported', { exact: true })
    ).toBeVisible();
    await expect(page.getByText(/didn’t upload\. Try again/)).toHaveCount(0);

    const { privateProjectId } = readHarnessManifest().fixtures;
    expect(tokens.length).toBeGreaterThan(0);
    const phone = await page.context().newPage();
    await phone.goto(`/upload/${privateProjectId}?token=${tokens.at(-1)}`);
    const phoneName = 'phone-' + randomUUID() + '.txt';
    await phone.locator('input[type=file]').setInputFiles(text(phoneName));
    const item = phone.getByRole('listitem').filter({ hasText: phoneName });
    await expect(item).toContainText(
        'This file type isn’t supported. Nothing else is affected. Save it as a JPEG, PNG or WebP image, or an MP4 video, and upload it again.',
        { timeout: 45_000 }
    );
    await expect(item).not.toContainText('Try again');
    await phone.close();
});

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
