import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { openInteractionEditor, placeLayers } from '../support/editorStage';
import { actorStorageState } from '../support/harness';
import { VIDEO_FIXTURE_BASE64 } from '../support/mediaFixtures';
import { expect, test, type Locator, type Page } from '../support/test';

test.use({ storageState: actorStorageState('user_editor') });

const file = (name: string) => readFileSync(resolve(process.cwd(), 'apps/web/public', name));

type Projected = {
    numericId: number;
    type: string;
    url?: string;
    name?: string;
    config: Record<string, unknown> & { cx: number; cy: number; zIndex: number };
};

/** The layer the live connection holds. */
function projected(page: Page, numericId: number) {
    return page.evaluate(
        (id) =>
            (
                window as unknown as { __EDITOR_ENGINE__: { projected: Map<number, Projected> } }
            ).__EDITOR_ENGINE__.projected.get(id) ?? null,
        numericId
    );
}

function selection(page: Page) {
    return page.evaluate(
        () =>
            (
                window as unknown as {
                    __EDITOR_STORE__: { getState: () => { selectedLayerIds: string[] } };
                }
            ).__EDITOR_STORE__.getState().selectedLayerIds
    );
}

async function setNumberField(field: Locator, value: string) {
    await field.click();
    await field.press('ControlOrMeta+A');
    await field.pressSequentially(value);
    await field.press('Enter');
}

/** Uploads through the open Upload media dialog. */
async function upload(page: Page, files: { name: string; buffer: Buffer }[]) {
    const dialog = page.getByRole('dialog', { name: 'Upload media' });
    // The phone code shows once the upload session is ready to take files.
    await expect(dialog.getByAltText('Code for uploading from a phone')).toBeVisible();
    await dialog
        .locator('input[type="file"]')
        .setInputFiles(files.map((f) => ({ ...f, mimeType: 'image/png' })));
    return dialog;
}

test('Replace… swaps an image for a picked or uploaded file and keeps its place (decision 86)', async ({
    page
}) => {
    test.setTimeout(150_000);
    const id = randomUUID().slice(0, 8);
    const first = `replace-first-${id}.png`;
    const picked = `replace-picked-${id}.png`;
    const uploaded = `replace-uploaded-${id}.png`;

    await openInteractionEditor(page);
    await page.getByRole('tab', { name: 'Media' }).click();
    const media = page.getByRole('tabpanel', { name: 'Media' });
    await media
        .getByRole('button', { name: /^(Upload|Drop files here, or choose files to upload)$/ })
        .first()
        .click();
    const panelUpload = await upload(page, [
        { name: first, buffer: file('favicon-96x96.png') },
        { name: picked, buffer: file('apple-touch-icon.png') }
    ]);
    const tile = (scope: Locator, name: string) =>
        scope.locator('[data-asset-id]').filter({ hasText: name });
    await expect(tile(media, first)).toBeVisible({ timeout: 45_000 });
    await expect(tile(media, picked)).toBeVisible({ timeout: 45_000 });
    if (await panelUpload.isVisible()) await page.keyboard.press('Escape');
    await expect(panelUpload).toHaveCount(0);

    // Place the first file, turn it, and put a shape over it.
    await tile(media, first).click();
    await expect.poll(() => selection(page)).toHaveLength(1);
    const numericId = Number((await selection(page))[0]);
    await expect.poll(async () => (await projected(page, numericId))?.type).toBe('image');
    await page.getByRole('tab', { name: 'Element' }).click();
    await setNumberField(page.getByLabel('Rotation, degrees'), '15');
    await expect.poll(async () => (await projected(page, numericId))?.config.rotation).toBe(15);
    const placed = (await projected(page, numericId))!;
    await placeLayers(page, [
        {
            numericId: numericId + 50,
            type: 'shape',
            shape: 'rectangle',
            config: {
                cx: placed.config.cx + 400,
                cy: placed.config.cy,
                width: 120,
                height: 120,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                zIndex: placed.config.zIndex + 1,
                visible: true
            },
            fill: '#2563eb',
            strokeColor: '#bfdbfe',
            strokeDash: [],
            strokeWidth: 0
        }
    ]);
    await page.evaluate(
        (ids) =>
            (
                window as unknown as {
                    __EDITOR_STORE__: { setState: (s: { selectedLayerIds: string[] }) => void };
                }
            ).__EDITOR_STORE__.setState({ selectedLayerIds: ids }),
        [String(numericId)]
    );

    // From the inspector, pick another image from the project's media.
    await page.getByRole('button', { name: 'Replace…' }).click();
    const picker = page.getByRole('dialog', { name: 'Replace with another image' });
    await expect(tile(picker, picked)).toHaveAttribute('aria-disabled', 'false', {
        timeout: 45_000
    });
    await tile(picker, picked).click();
    await expect(picker).toHaveCount(0);
    await expect.poll(async () => (await projected(page, numericId))?.url).not.toBe(placed.url);
    const swapped = (await projected(page, numericId))!;
    expect(swapped.url).toMatch(/^\/api\/assets\//);
    expect(swapped.name).toBe(placed.name);
    expect(swapped.config).toEqual(placed.config);
    expect((await projected(page, numericId + 50))!.config.zIndex).toBe(placed.config.zIndex + 1);

    // One undo brings the first file back, in the same place.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(async () => (await projected(page, numericId))?.url).toBe(placed.url);
    expect((await projected(page, numericId))!.config).toEqual(placed.config);

    // From the slide menu, opened from the keyboard at the selection, upload a new file and use it.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Shift+F10');
    const menu = page.getByRole('menu', { name: 'Slide menu' });
    await menu.getByRole('menuitem', { name: /^Replace…/ }).click();
    await expect(picker).toBeVisible();
    await picker.getByRole('button', { name: 'Upload', exact: true }).first().click();
    await upload(page, [{ name: uploaded, buffer: file('web-app-manifest-192x192.png') }]);
    // The upload is used as soon as it is ready, with nothing more to pick, and both dialogs close.
    await expect
        .poll(async () => (await projected(page, numericId))?.url, { timeout: 45_000 })
        .not.toBe(placed.url);
    await expect(page.getByRole('dialog', { name: 'Upload media' })).toHaveCount(0);
    await expect(picker).toHaveCount(0);
    const fromUpload = (await projected(page, numericId))!;
    expect(fromUpload.url).not.toBe(swapped.url);
    expect(fromUpload.name).toBe(placed.name);
    expect(fromUpload.config).toEqual(placed.config);
});

test('Replace… offers Upload when the project has no file of that kind yet (decision 86)', async ({
    page
}) => {
    test.setTimeout(120_000);
    await openInteractionEditor(page);
    // A video layer in a project with no videos: the picker has nothing to choose from.
    const numericId = 640;
    await placeLayers(page, [
        {
            numericId,
            type: 'video',
            name: 'missing-clip',
            url: '/api/assets/missing-clip.mp4',
            duration: 4,
            loop: true,
            rvfcActive: false,
            playback: { status: 'paused', anchorMediaTime: 0, anchorServerTime: 0 },
            config: {
                cx: 600,
                cy: 500,
                width: 320,
                height: 180,
                rotation: 10,
                scaleX: 1,
                scaleY: 1,
                zIndex: 640,
                visible: true
            }
        }
    ]);
    const placed = (await projected(page, numericId))!;
    await page.getByRole('tab', { name: 'Element' }).click();
    await page.getByRole('button', { name: 'Replace…' }).click();
    const picker = page.getByRole('dialog', { name: 'Replace with another video' });
    await expect(picker.locator('[data-asset-id]')).toHaveCount(0);
    await picker
        .getByRole('button', { name: 'Drop files here, or choose files to upload' })
        .first()
        .click();
    const dialog = page.getByRole('dialog', { name: 'Upload media' });
    await expect(dialog.getByAltText('Code for uploading from a phone')).toBeVisible();
    await dialog.locator('input[type="file"]').setInputFiles({
        name: `replace-clip-${randomUUID().slice(0, 8)}.mp4`,
        mimeType: 'video/mp4',
        buffer: Buffer.from(VIDEO_FIXTURE_BASE64, 'base64')
    });
    await expect
        .poll(async () => (await projected(page, numericId))?.url, { timeout: 60_000 })
        .not.toBe(placed.url);
    const swapped = (await projected(page, numericId))!;
    expect(swapped.url).toMatch(/^\/api\/assets\/.+\.mp4$/);
    expect(swapped.name).toBe('missing-clip');
    expect(swapped.config).toEqual(placed.config);
    await expect(dialog).toHaveCount(0);
    await expect(picker).toHaveCount(0);
});
