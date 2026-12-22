import { expect, type Page } from 'playwright/test';

// The room's Gallery, driven as people drive it: shared by the room-safety and stop specs.

export const PUBLIC_PROJECT = 'Harness Public Project';

export { clearGalleryWall as clearWall } from './harness';

export async function openGallery(page: Page, wallId: string, enrolled = true) {
    await page.goto(`/gallery?w=${wallId}&c=0&r=0${enrolled ? '&enroll' : ''}`);
    await expect(page.getByText(PUBLIC_PROJECT, { exact: true }).first()).toBeVisible({
        timeout: 20_000
    });
    await expect
        .poll(
            () =>
                // The engine is replaced while the page settles; wait for an authenticated one.
                page.evaluate(
                    () =>
                        (window as { __GALLERY_ENGINE__?: { bus?: { ready?: boolean } } })
                            .__GALLERY_ENGINE__?.bus?.ready === true
                ),
            {
                timeout: 20_000
            }
        )
        .toBe(true);
}

export async function showProject(
    gallery: Page,
    title: { hasText: string } | { hasNotText: string }
) {
    const card = gallery.locator('button[aria-haspopup="dialog"]').filter(title).first();
    await card.click();
    // A minimised presentation keeps its own Show on display; use the opened card's.
    const content = await card.getAttribute('aria-controls');
    await gallery
        .locator(`[id="${content}"]`)
        .getByRole('button', { name: 'Show on display' })
        .click();
}
