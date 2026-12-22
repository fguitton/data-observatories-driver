import { actorStorageState, layerRow, openLayer, readHarnessManifest } from '../support/harness';
import { expect, type Page, test } from '../support/test';

type Box = { x: number; y: number; width: number; height: number };

function overlaps(a: Box, b: Box) {
    return (
        a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
    );
}

/** The slide area actually visible: the stage viewport without its scroll bar. */
function visibleSlide(page: Page) {
    return page.locator('#slate').evaluate((slate) => {
        const rect = slate.getBoundingClientRect();
        return {
            x: rect.left + slate.clientLeft,
            y: rect.top + slate.clientTop,
            width: slate.clientWidth,
            height: slate.clientHeight
        };
    });
}

test.use({ storageState: actorStorageState('user_admin') });

// The user's window shows about 1360 × 570 of the editor; the larger one is the suite default.
for (const viewport of [
    { width: 1360, height: 760 },
    { width: 1680, height: 1050 }
]) {
    test(`the text bar stays on the visible slide without covering the text at ${viewport.width} × ${viewport.height}`, async ({
        page
    }, testInfo) => {
        await page.setViewportSize(viewport);
        const { toolbarProjectId, toolbarCommitId, toolbarSlideIds } =
            readHarnessManifest().fixtures;
        const slideId = toolbarSlideIds[Math.min(testInfo.retry, toolbarSlideIds.length - 1)];
        await page.goto(`/quarry/editor/${toolbarProjectId}/${toolbarCommitId}/${slideId}`);
        await expect(page.getByText('Loading slide...')).toBeHidden();
        await expect(await layerRow(page, 'Harness focus text')).toBeVisible();
        await openLayer(page, 'Harness focus text');
        await page.getByRole('button', { name: 'Edit text' }).click();

        const dialog = page.getByRole('dialog', { name: 'Edit text' });
        const bar = dialog.getByRole('group', { name: 'Text formatting' });
        const editor = dialog.locator('[contenteditable="true"]');
        await expect(editor).toContainText('Harness focus text');
        await editor.click();
        await expect(bar).toHaveAttribute('data-side', /.+/);

        const check = async () => {
            const slide = await visibleSlide(page);
            const barBox = await bar.boundingBox();
            const textBox = await editor.boundingBox();
            if (!barBox || !textBox) throw new Error('The text or its bar was not measurable');
            // Whole on the visible slide: not under the overview, the side panels or off screen.
            expect(barBox.x).toBeGreaterThanOrEqual(slide.x);
            expect(barBox.y).toBeGreaterThanOrEqual(slide.y);
            expect(barBox.x + barBox.width).toBeLessThanOrEqual(slide.x + slide.width);
            expect(barBox.y + barBox.height).toBeLessThanOrEqual(slide.y + slide.height);
            // Beside the text box when there is room, so the text stays visible.
            const side = await bar.getAttribute('data-side');
            if (side === 'above-box' || side === 'below-box')
                expect(overlaps(barBox, textBox)).toBe(false);
            // Never over the caret line.
            const caret = await page.evaluate(() => {
                const range = window.getSelection()?.getRangeAt(0);
                const line = range?.getClientRects()[0];
                return line && { x: line.left, y: line.top, width: 1, height: line.height };
            });
            if (caret) expect(overlaps(barBox, caret)).toBe(false);
            await expect(bar.getByRole('button', { name: 'Done' })).toBeInViewport({ ratio: 1 });
        };
        await check();

        // The caret at the end of the text: the bar still keeps clear of it.
        await editor.press('End');
        await check();
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
    });
}
