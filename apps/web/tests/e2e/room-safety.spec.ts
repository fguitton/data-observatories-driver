import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { ObjectId, type Db, type Document } from 'mongodb';

import {
    actorStorageState,
    endGalleryPresentation,
    installDeviceIdentity,
    readHarnessManifest,
    waitForCanvasReady,
    waitForWallBusReady,
    waitForWallCleared,
    waitForWallHydrated,
    type HarnessManifest
} from '../support/harness';
import { clearWall, openGallery, PUBLIC_PROJECT, showProject } from '../support/room';
import {
    expect,
    test,
    type Browser,
    type BrowserContext,
    type Locator,
    type Page
} from '../support/test';

// Decided room behaviour (decision 5 and the gallery register): a presentation survives its
// screens reloading, only the room or an operator gives a wall away, and every refusal says why.

/** `GALLERY_RECONNECT_GRACE_MS` in server/bus/bus.takeover.ts. */
const GALLERY_GRACE_MS = 15_000;

type Engine = {
    sendJSON: (message: unknown) => boolean | void;
    unbindWall: (wallId: string) => void;
    onBindWallResult: (
        callback: (result: { requestId: string; reason?: string }) => void
    ) => () => void;
};

async function newContext(
    browser: Browser,
    manifest: HarnessManifest,
    options: { kind?: 'wall' | 'gallery'; storageState?: string } = {}
): Promise<BrowserContext> {
    const context = await browser.newContext({
        // Exercise the same journeys with wall and competing Gallery on a separate gateway.
        baseURL:
            (options.kind === 'wall' || options.storageState) && process.env.TEST_SECOND_GATEWAY
                ? process.env.TEST_SECOND_GATEWAY
                : manifest.baseUrl,
        viewport: { width: 1440, height: 900 },
        locale: 'en-GB',
        timezoneId: 'Europe/London',
        reducedMotion: 'reduce',
        ...(options.storageState ? { storageState: options.storageState } : {})
    });
    if (options.kind)
        await installDeviceIdentity(context, {
            kind: options.kind,
            device:
                options.kind === 'wall'
                    ? manifest.devices.dev_wall_gallery
                    : manifest.devices.dev_gallery_active,
            wallId: manifest.fixtures.galleryWallId
        });
    return context;
}

/** The standard controller draws Hide controls and Hold to end in its own frame's side bar. */
async function inController(gallery: Page, name: string) {
    const framed = gallery
        .frameLocator('iframe[title^="Controller for "]')
        .getByRole('button', { name, exact: true });
    await framed.waitFor({ state: 'attached', timeout: 20_000 });
    return framed;
}

/**
 * One tap sets the presentation aside. A person taps the button where they see it; the
 * automation clicks where it will rest, so it waits until the opening morph has settled.
 */
async function hideControls(gallery: Page) {
    await gallery.locator('iframe[title^="Controller for "]').click({ trial: true });
    await (await inController(gallery, 'Hide controls')).click();
    await expect(
        gallery
            .frameLocator('iframe[title^="Controller for "]')
            .getByRole('button', { name: 'Hide controls', exact: true })
    ).toBeHidden();
    await expect(gallery.getByText('Presenting', { exact: true }).first()).toBeVisible();
}

test('a presentation stays on the wall while its screens reload (GAL-56)', async ({ browser }) => {
    test.setTimeout(90_000);
    const manifest = readHarnessManifest();
    const wallId = manifest.fixtures.galleryWallId;
    const contexts = [
        await newContext(browser, manifest, { kind: 'gallery' }),
        await newContext(browser, manifest, { kind: 'wall' })
    ];
    try {
        const gallery = await contexts[0].newPage();
        let wall = await contexts[1].newPage();
        await Promise.all([openGallery(gallery, wallId), wall.goto(`/wall?w=${wallId}&c=0&r=0`)]);
        await waitForWallBusReady(wall);
        await clearWall(gallery, wallId);
        await waitForWallCleared(wall);
        await showProject(gallery, { hasText: PUBLIC_PROJECT });
        await waitForWallHydrated(wall, { source: 'gallery', foregroundLayerCount: 6 });

        // Every screen goes away for longer than the old 5 s release.
        await wall.close();
        await gallery.waitForTimeout(7_000);
        await expect(gallery.getByText('Presenting', { exact: true }).first()).toBeVisible();

        // The screen returns to the same presentation.
        wall = await contexts[1].newPage();
        await wall.goto(`/wall?w=${wallId}&c=0&r=0`);
        await waitForWallBusReady(wall);
        await waitForWallHydrated(wall, { source: 'gallery', foregroundLayerCount: 6 });
        await endGalleryPresentation(gallery);
        await waitForWallCleared(wall);
    } finally {
        for (const context of contexts) await context.close();
    }
});

test('the server refuses a Gallery bind whose layout the wall does not take, and says so (GAL-20, GAL-23)', async ({
    browser
}) => {
    const manifest = readHarnessManifest();
    const { galleryWallId, multiWallProjectId, multiWallCommitId, multiWallSlideId } =
        manifest.fixtures;
    const context = await newContext(browser, manifest, { kind: 'gallery' });
    try {
        const gallery = await context.newPage();
        await openGallery(gallery, galleryWallId);
        // A 2 × 2 presentation for the 16 × 4 Gallery wall.
        const reason = await gallery.evaluate(
            ({ wallId, projectId, commitId, slideId }) =>
                new Promise<string | undefined>((resolve, reject) => {
                    const engine = (window as unknown as { __GALLERY_ENGINE__: Engine })
                        .__GALLERY_ENGINE__;
                    const requestId = 'layout-' + Date.now();
                    const timer = setTimeout(
                        () => reject(new Error('No bind_wall_result')),
                        10_000
                    );
                    engine.onBindWallResult((result) => {
                        if (result.requestId !== requestId) return;
                        clearTimeout(timer);
                        resolve(result.reason);
                    });
                    engine.sendJSON({
                        type: 'bind_wall',
                        requestId,
                        wallId,
                        projectId,
                        commitId,
                        slideId
                    });
                }),
            {
                wallId: galleryWallId,
                projectId: multiWallProjectId,
                commitId: multiWallCommitId,
                slideId: multiWallSlideId
            }
        );
        expect(reason).toBe('layout_mismatch');
    } finally {
        await context.close();
    }
});

/** Studio's request to show a draft on a wall, sent as the editor sends it; resolves with the answer. */
async function requestWall(
    studio: Page,
    target: { wallId: string; projectId: string; commitId: string; slideId: string }
) {
    await expect
        .poll(
            () =>
                studio.evaluate(
                    () =>
                        (window as { __EDITOR_ENGINE__?: { bus?: { ready?: boolean } } })
                            .__EDITOR_ENGINE__?.bus?.ready === true
                ),
            { timeout: 20_000 }
        )
        .toBe(true);
    return studio.evaluate(
        ({ wallId, projectId, commitId, slideId }) =>
            new Promise<{ allow: boolean; reason?: string }>((resolve, reject) => {
                const engine = (
                    window as unknown as {
                        __EDITOR_ENGINE__: {
                            sendJSON: (message: unknown) => boolean;
                            onBindOverride: (
                                callback: (r: {
                                    type: string;
                                    requestId: string;
                                    allow?: boolean;
                                    reason?: string;
                                }) => void
                            ) => () => void;
                        };
                    }
                ).__EDITOR_ENGINE__;
                // Sent again each second until the editor has joined its project's scope;
                // before that the bus drops the request unanswered.
                const asked = new Set<string>();
                const ask = () => {
                    const requestId = 'draft-' + Date.now();
                    asked.add(requestId);
                    engine.sendJSON({
                        type: 'request_bind_wall',
                        requestId,
                        wallId,
                        projectId,
                        commitId,
                        slideId
                    });
                };
                const retry = setInterval(ask, 1_000);
                const timer = setTimeout(() => {
                    clearInterval(retry);
                    reject(new Error('No answer'));
                }, 15_000);
                engine.onBindOverride((r) => {
                    if (!asked.has(r.requestId) || r.type !== 'bind_override_result') return;
                    clearTimeout(timer);
                    clearInterval(retry);
                    resolve({ allow: r.allow === true, reason: r.reason });
                });
                ask();
            }),
        target
    );
}

// PLT-23, PLT-84: a wall that does not accept drafts takes none from Studio, for operators and
// editors alike. Administrators may start any project on any wall (decision 99).
test('only an administrator shows a draft on a wall that does not accept drafts (PLT-23, PLT-84, decision 99)', async ({
    browser
}) => {
    const manifest = readHarnessManifest();
    const { editorProjectId, editorCommitId, editorSlideId, controllerWallId } = manifest.fixtures;
    const target = {
        wallId: controllerWallId,
        projectId: editorProjectId,
        commitId: editorCommitId,
        slideId: editorSlideId
    };
    const open = async (actor: 'user_admin' | 'user_editor') => {
        const context = await newContext(browser, manifest, {
            storageState: actorStorageState(actor)
        });
        const studio = await context.newPage();
        await studio.goto(`/quarry/editor/${editorProjectId}/${editorCommitId}/${editorSlideId}`);
        await expect(studio.locator('.konvajs-content canvas').first()).toBeAttached({
            timeout: 20_000
        });
        return { context, studio };
    };

    const editor = await open('user_editor');
    try {
        expect(await requestWall(editor.studio, target)).toEqual({
            allow: false,
            reason: 'denied'
        });
    } finally {
        await editor.context.close();
    }

    const admin = await open('user_admin');
    try {
        const result = await requestWall(admin.studio, target);
        expect(result.allow).toBe(true);
        // Leave the wall as it was: the administrator's Studio ends its own presentation.
        await admin.studio.evaluate(
            (wallId) =>
                (
                    window as unknown as {
                        __EDITOR_ENGINE__: { sendJSON: (message: unknown) => boolean };
                    }
                ).__EDITOR_ENGINE__.sendJSON({ type: 'unbind_wall', wallId }),
            controllerWallId
        );
    } finally {
        await admin.context.close();
    }
});

test('a second Gallery asks the room, and the hold and its alternative behave as decided (#12, #16, GAL-36, GAL-38, GAL-45)', async ({
    browser
}) => {
    test.setTimeout(120_000);
    const manifest = readHarnessManifest();
    const wallId = manifest.fixtures.galleryWallId;
    const contexts = [
        await newContext(browser, manifest, { kind: 'gallery' }),
        await newContext(browser, manifest, { storageState: actorStorageState('user_admin') })
    ];
    try {
        const [a, b] = [await contexts[0].newPage(), await contexts[1].newPage()];
        // Start from an idle wall, then open both Galleries on it.
        await openGallery(a, wallId);
        await clearWall(a, wallId);
        await expect(a.getByText('Presenting', { exact: true })).toHaveCount(0, {
            timeout: 10_000
        });
        await a.reload();
        await Promise.all([openGallery(a, wallId), openGallery(b, wallId, false)]);
        await showProject(a, { hasText: PUBLIC_PROJECT });
        await expect(a.getByText('Presenting', { exact: true }).first()).toBeVisible({
            timeout: 20_000
        });

        // Flow review #12: Gallery B asks; the Gallery presenting decides. B first sets aside
        // the presentation it is shown, as a visitor would, to pick another project.
        await expect(b.getByText('Presenting', { exact: true }).first()).toBeVisible({
            timeout: 20_000
        });
        await hideControls(b);
        await showProject(b, { hasNotText: PUBLIC_PROJECT });
        const card = a.getByRole('alertdialog', { name: 'Another Gallery wants the display' });
        await expect(card).toBeVisible({ timeout: 10_000 });
        // GAL-45: the card is the only announcement; no toast repeats it.
        await expect(a.getByText(/wants to take over/)).toHaveCount(0);
        await expect(card.getByRole('button', { name: 'Keep the display' })).toBeFocused();
        // GAL-45: Esc means Keep.
        await a.keyboard.press('Escape');
        await expect(card).toBeHidden();
        await expect(a.getByText('You kept the display')).toBeVisible();
        await expect(
            b.getByRole('alert').filter({
                hasText: 'Nothing changed, because the Gallery presenting on this display kept it.'
            })
        ).toBeVisible({ timeout: 10_000 });
        await expect(a.getByText('Presenting', { exact: true }).first()).toBeVisible();

        // Flow review #16: a short tap says how the control works and ends nothing.
        const hold = await inController(a, 'Hold to end the presentation');
        await hold.click();
        const slot = (await inController(a, 'Hold to end the presentation')).locator('xpath=..');
        // The label under the control changes, and a screen reader hears the same hint.
        await expect(
            slot.locator('[aria-hidden="true"]', { hasText: 'Press and hold to end' })
        ).toBeVisible();
        await expect(slot.locator('[aria-live]', { hasText: 'Press and hold to end' })).toHaveCount(
            1
        );
        await expect(a.getByText('Presenting', { exact: true }).first()).toBeVisible();

        // GAL-36: a second finger neither restarts nor cancels the hold.
        await hold.dispatchEvent('pointerdown', { pointerId: 1, isPrimary: true, button: 0 });
        await hold.dispatchEvent('pointerdown', { pointerId: 2, isPrimary: false, button: 0 });
        await hold.dispatchEvent('pointerup', { pointerId: 2, isPrimary: false, button: 0 });
        await expect(a.getByText('Presentation ended').first()).toBeVisible({ timeout: 5_000 });
        await expect(a.getByRole('button', { name: 'Undo' })).toBeVisible();

        await showProject(a, { hasText: PUBLIC_PROJECT });
        await expect(a.getByText('Presenting', { exact: true }).first()).toBeVisible({
            timeout: 20_000
        });

        // GAL-38: the first press arms, the second ends and moves focus to Undo. The controller
        // finishes loading its slides first; its side bar is drawn afresh when it does.
        await expect(
            a
                .frameLocator('iframe[title^="Controller for "]')
                .getByRole('button', { name: /Rendering baseline/ })
        ).toBeVisible({ timeout: 20_000 });
        const endNow = await inController(a, 'End presentation now');
        await endNow.focus();
        await endNow.press('Enter');
        await expect(
            endNow.locator('xpath=..').locator('[aria-live]', {
                hasText: 'Press again to end the presentation for the room'
            })
        ).toHaveCount(1);
        await a.waitForTimeout(1_500);
        await expect(a.getByText('Presenting', { exact: true }).first()).toBeVisible();
        await expect(
            endNow.locator('xpath=..').locator('[aria-live]', {
                hasText: 'Press again to end the presentation for the room'
            })
        ).toHaveCount(1);
        await endNow.press('Enter');
        // The card closes and the wall goes dark.
        await expect(a.locator('iframe[title^="Controller for "]')).toHaveCount(0);
        await expect(a.getByText('Presenting', { exact: true })).toHaveCount(0);
        // Focus moves to this end's Undo (an earlier end's toast may still be showing).
        await expect(a.locator('[data-sonner-toast] button:focus')).toHaveText('Undo');
    } finally {
        for (const context of contexts) await context.close();
    }
});

test('the takeover card counts down the time left, even on a kiosk clock running ahead (countdown basis)', async ({
    browser
}) => {
    test.setTimeout(90_000);
    const manifest = readHarnessManifest();
    const wallId = manifest.fixtures.galleryWallId;
    const contexts = [
        await newContext(browser, manifest, { kind: 'gallery' }),
        await newContext(browser, manifest, { storageState: actorStorageState('user_admin') })
    ];
    try {
        const [a, b] = [await contexts[0].newPage(), await contexts[1].newPage()];
        // The presenting kiosk's clock is 25 s ahead of the server.
        await a.clock.setSystemTime(Date.now() + 25_000);
        await openGallery(a, wallId);
        await clearWall(a, wallId);
        await expect(a.getByText('Presenting', { exact: true })).toHaveCount(0, {
            timeout: 10_000
        });
        await a.reload();
        await Promise.all([openGallery(a, wallId), openGallery(b, wallId, false)]);
        await showProject(a, { hasText: PUBLIC_PROJECT });
        await expect(b.getByText('Presenting', { exact: true }).first()).toBeVisible({
            timeout: 20_000
        });
        await hideControls(b);
        await showProject(b, { hasNotText: PUBLIC_PROJECT });

        const card = a.getByRole('alertdialog', { name: 'Another Gallery wants the display' });
        await expect(card).toBeVisible({ timeout: 10_000 });
        await expect(card.getByText(/answer within 1[5-9] s|answer within 20 s/)).toBeVisible();
        // Still asking a few seconds later: the skew did not lapse it.
        await a.waitForTimeout(3_000);
        await expect(card).toBeVisible();
        await card.getByRole('button', { name: 'Keep the display' }).click();
        await expect(card).toBeHidden();
        await endGalleryPresentation(a);
    } finally {
        for (const context of contexts) await context.close();
    }
});

// GAL-47, GAL-48: a Gallery reloading within the grace is still the room; one gone past it is not.
test('Studio asks a Gallery that is reloading, and goes live directly once it is gone (GAL-47)', async ({
    browser
}) => {
    test.setTimeout(120_000);
    const manifest = readHarnessManifest();
    const {
        ownershipWallId,
        publicProjectId,
        publicCommitId,
        publicSlideId,
        galleryAlternateSlideId
    } = manifest.fixtures;
    const wallName = 'Test Ownership Wall';
    const galleryContext = await newContext(browser, manifest);
    await installDeviceIdentity(galleryContext, {
        kind: 'gallery',
        device: manifest.devices.dev_gallery_ownership,
        wallId: ownershipWallId
    });
    const studioContext = await newContext(browser, manifest, {
        storageState: actorStorageState('user_editor')
    });
    // Studio shows itself live only while the wall has a screen connected.
    const wallContext = await newContext(browser, manifest);
    await installDeviceIdentity(wallContext, {
        kind: 'wall',
        device: manifest.devices.dev_wall_ownership,
        wallId: ownershipWallId
    });
    try {
        const screen = await wallContext.newPage();
        await screen.goto(`/wall?w=${ownershipWallId}&c=0&r=0`);
        await waitForWallBusReady(screen);
        let gallery = await galleryContext.newPage();
        await openGallery(gallery, ownershipWallId);
        await clearWall(gallery, ownershipWallId);
        await expect(gallery.getByText('Presenting', { exact: true })).toHaveCount(0, {
            timeout: 10_000
        });
        await gallery.reload();
        await openGallery(gallery, ownershipWallId);
        await showProject(gallery, { hasText: PUBLIC_PROJECT });
        await expect(gallery.getByText('Presenting', { exact: true }).first()).toBeVisible({
            timeout: 20_000
        });

        const studio = await studioContext.newPage();
        await studio.goto(
            `/quarry/editor/${publicProjectId}/${publicCommitId}/${galleryAlternateSlideId}`
        );
        await waitForCanvasReady(studio, '#slate canvas');
        const ask = async (expected: Locator) => {
            await studio.locator('button[title="Show on display"]').click();
            const wall = studio.getByRole('button', { name: new RegExp(wallName) });
            await wall.click();
            // No screen of the wall is connected: the picker asks for a second click.
            const offline = studio.getByText(
                'No screens are connected. Click again to show on this display anyway; it appears when the screens come back.'
            );
            await expect(expected.or(offline)).toBeVisible({ timeout: 15_000 });
            if (await offline.isVisible()) await wall.click();
            await expect(expected).toBeVisible({ timeout: 15_000 });
        };
        const live = studio.getByText(`LIVE on ${wallName}`);
        const stopLive = async () => {
            await studio.getByRole('button', { name: 'Stop live' }).click();
            await studio
                .getByRole('alertdialog')
                .getByRole('button', { name: 'Stop live' })
                .click();
            await expect(live).toBeHidden({ timeout: 15_000 });
        };

        // Reloading: the Gallery has gone for a moment when Studio asks. The room is still asked,
        // and the Gallery that comes back answers.
        await gallery.close();
        await ask(studio.getByText(`Asking the room on ${wallName}`));
        gallery = await galleryContext.newPage();
        await gallery.goto(`/gallery?w=${ownershipWallId}&c=0&r=0&enroll`);
        const takeover = gallery.getByRole('alertdialog', {
            name: 'Editor Test wants the display'
        });
        await expect(takeover).toBeVisible({ timeout: 15_000 });
        await takeover.getByRole('button', { name: 'Hand over the display' }).click();
        await expect(live).toBeVisible({ timeout: 15_000 });
        // Stop live gives the display back to the presentation it replaced (AUT-47).
        await studio.getByRole('button', { name: 'Stop live' }).click();
        await expect(studio.getByRole('alertdialog')).toContainText(
            new RegExp(
                `The display returns to ${PUBLIC_PROJECT}, (Release \\d+, )?slide \\d+, from the Gallery\\. Your draft stays saved\\.`
            )
        );
        await studio.getByRole('alertdialog').getByRole('button', { name: 'Stop live' }).click();
        await expect(live).toBeHidden({ timeout: 15_000 });
        await expect(gallery.getByText('Presenting', { exact: true }).first()).toBeVisible({
            timeout: 15_000
        });

        // Gone past the grace: someone else's live session holds the wall and there is nobody
        // to ask, so Studio goes live at once and says why (no 20 s wait for a timeout).
        await gallery.close();
        await studio.waitForTimeout(GALLERY_GRACE_MS + 1_000);
        const other = await (
            await newContext(browser, manifest, { storageState: actorStorageState('user_admin') })
        ).newPage();
        await other.goto(`/quarry/editor/${publicProjectId}/${publicCommitId}/${publicSlideId}`);
        await waitForCanvasReady(other, '#slate canvas');
        await other.locator('button[title="Show on display"]').click();
        await other.getByRole('button', { name: new RegExp(wallName) }).click();
        await expect(other.getByText(`LIVE on ${wallName}`)).toBeVisible({ timeout: 15_000 });
        await ask(live);
        await expect(
            studio
                .getByText(
                    'No one is using the Gallery in that room, so your slides show straight away.'
                )
                .first()
        ).toBeVisible();
        await expect(studio.getByText(`Asking the room on ${wallName}`)).toHaveCount(0);
        await stopLive();
        await other.context().close();
    } finally {
        await studioContext.close();
        await galleryContext.close();
        await wallContext.close();
    }
});

// AUT-45: a Gallery whose presence is unknown is not an approver. A gateway the cluster cannot
// reach leaves the room's presence unknown: Studio is told at once and nothing binds.
test('Studio is told it cannot reach the room when a gateway’s presence is unknown (AUT-45)', async ({
    browser,
    harnessDatabase
}) => {
    test.setTimeout(90_000);
    const manifest = readHarnessManifest();
    const {
        ownershipWallId,
        publicProjectId,
        publicCommitId,
        publicSlideId,
        galleryAlternateSlideId
    } = manifest.fixtures;
    const wallName = 'Test Ownership Wall';
    // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
    const members = harnessDatabase.collection<{ _id: string; protocol: number }>(
        'vizzyClusterMembers'
    );
    const unreachable = 'unreachable-' + crypto.randomUUID();
    const contexts = [
        await newContext(browser, manifest),
        await newContext(browser, manifest, { storageState: actorStorageState('user_admin') }),
        await newContext(browser, manifest, { storageState: actorStorageState('user_editor') })
    ];
    await installDeviceIdentity(contexts[0], {
        kind: 'wall',
        device: manifest.devices.dev_wall_ownership,
        wallId: ownershipWallId
    });
    try {
        const screen = await contexts[0].newPage();
        await screen.goto(`/wall?w=${ownershipWallId}&c=0&r=0`);
        await waitForWallBusReady(screen);
        // Someone else's live session holds the wall; with every gateway known and no Gallery,
        // it went live directly.
        const other = await contexts[1].newPage();
        await other.goto(`/quarry/editor/${publicProjectId}/${publicCommitId}/${publicSlideId}`);
        await waitForCanvasReady(other, '#slate canvas');
        await other.locator('button[title="Show on display"]').click();
        await other.getByRole('button', { name: new RegExp(wallName) }).click();
        await expect(other.getByText(`LIVE on ${wallName}`)).toBeVisible({ timeout: 15_000 });

        // A second gateway registers that nobody can reach: its presence is unknown. A real
        // gateway serves no one until every member, this one included, has linked to it, and
        // this one links only to members its heartbeat has seen; this row skips that admission.
        const self = await members.findOne({});
        await members.insertOne({
            _id: unreachable,
            node: unreachable,
            endpoint: 'ws://127.0.0.1:9/',
            protocol: self!.protocol,
            build: 'unreachable',
            draining: false,
            metrics: null,
            seen: new Date(),
            expires: new Date(Date.now() + 120_000)
        } as never);
        // So wait until this gateway has seen the row and counts it as not reporting, as
        // Facility tells an administrator, before Studio asks.
        const facility = await contexts[1].newPage();
        await facility.goto(`/admin/walls/${ownershipWallId}`);
        await expect(
            facility.getByText('a server has not reported, so some may be missing')
        ).toBeVisible({ timeout: 15_000 });
        await facility.close();

        const studio = await contexts[2].newPage();
        await studio.goto(
            `/quarry/editor/${publicProjectId}/${publicCommitId}/${galleryAlternateSlideId}`
        );
        await waitForCanvasReady(studio, '#slate canvas');
        await studio.locator('button[title="Show on display"]').click();
        await studio.getByRole('button', { name: new RegExp(wallName) }).click();
        await expect(
            studio.getByText('Cannot reach the room’s Gallery. Try again in a moment.').first()
        ).toBeVisible({ timeout: 15_000 });
        await expect(studio.getByText(`Not shown on ${wallName}`)).toBeVisible();
        await expect(studio.getByText(`Asking the room on ${wallName}`)).toHaveCount(0);
        await expect(studio.getByText(`LIVE on ${wallName}`)).toHaveCount(0);
        // The other session keeps the wall.
        await expect(other.getByText(`LIVE on ${wallName}`)).toBeVisible();

        await other.getByRole('button', { name: 'Stop live' }).click();
        await other.getByRole('alertdialog').getByRole('button', { name: 'Stop live' }).click();
        await expect(other.getByText(`LIVE on ${wallName}`)).toBeHidden({ timeout: 15_000 });
    } finally {
        await members.deleteOne({ _id: unreachable });
        for (const context of contexts) await context.close();
    }
});

// GAL-60: a display keeps the release it presents until its session ends. Switch now restarts it
// on the newer release at slide 1, and asks the room first, as every route to a busy display does.
test('Switch now asks the room, then relaunches the display on the newer release (GAL-60)', async ({
    browser,
    harnessDatabase
}) => {
    test.setTimeout(120_000);
    const manifest = readHarnessManifest();
    const { ownershipWallId, publicProjectId, publicReleaseId: publicCommitId } = manifest.fixtures;
    const wallName = 'Test Ownership Wall';
    // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
    const commits = harnessDatabase.collection<Document>('commits');
    // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
    const projects = harnessDatabase.collection<Document>('projects');
    // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
    const walls = harnessDatabase.collection<{ wallId: string; boundCommitId?: string | null }>(
        'walls'
    );
    const galleryContext = await newContext(browser, manifest);
    await installDeviceIdentity(galleryContext, {
        kind: 'gallery',
        device: manifest.devices.dev_gallery_ownership,
        wallId: ownershipWallId
    });
    const wallContext = await newContext(browser, manifest);
    await installDeviceIdentity(wallContext, {
        kind: 'wall',
        device: manifest.devices.dev_wall_ownership,
        wallId: ownershipWallId
    });
    const authorContext = await newContext(browser, manifest, {
        storageState: actorStorageState('user_admin')
    });
    const shown = await commits.findOne({ _id: new ObjectId(publicCommitId) });
    const project = await projects.findOne({ _id: new ObjectId(publicProjectId) });
    const stage = project!.stages.find(
        (s: { publishedCommitId?: unknown }) => String(s.publishedCommitId) === publicCommitId
    );
    const newer = new ObjectId();
    const from = (shown!.releaseNumber as number | undefined) ?? null;
    const to = (from ?? 0) + 1;
    const publish = (commit: ObjectId) =>
        projects.updateOne(
            { _id: project!._id, 'stages.id': stage.id },
            { $set: { 'stages.$.publishedCommitId': commit } }
        );
    try {
        const screen = await wallContext.newPage();
        await screen.goto(`/wall?w=${ownershipWallId}&c=0&r=0`);
        await waitForWallBusReady(screen);
        const gallery = await galleryContext.newPage();
        await openGallery(gallery, ownershipWallId);
        await clearWall(gallery, ownershipWallId);
        await gallery.reload();
        await openGallery(gallery, ownershipWallId);
        await showProject(gallery, { hasText: PUBLIC_PROJECT });
        await expect(gallery.getByText('Presenting', { exact: true }).first()).toBeVisible({
            timeout: 20_000
        });
        await expect
            .poll(async () => (await walls.findOne({ wallId: ownershipWallId }))?.boundCommitId)
            .toBe(publicCommitId);

        // A newer release of the same format is published; the display keeps its own.
        const { _id: _shown, releaseNumber: _number, ...copy } = shown!;
        await savedVersion(harnessDatabase, publicProjectId, newer, null);
        await commits.insertOne({
            ...copy,
            _id: newer,
            message: 'Relaunch ' + newer.toHexString(),
            versionId: newer.toHexString(),
            releaseNumber: to,
            isMutableHead: false,
            isAutoSave: false
        });
        await publish(newer);

        const author = await authorContext.newPage();
        await author.goto('/quarry/projects/' + publicProjectId + '/versions');
        const chooser = author.getByRole('dialog', { name: /^Publish / });
        await expect(async () => {
            if (!(await chooser.isVisible()))
                await author
                    .getByRole('region', { name: 'Releases' })
                    .getByRole('button', { name: 'Publish…', exact: true })
                    .first()
                    .click({ timeout: 1500 });
            await expect(chooser).toBeVisible({ timeout: 1500 });
        }).toPass({ timeout: 12000 });
        const earlier = chooser
            .getByRole('region', { name: 'Displays on an earlier release' })
            .getByRole('listitem')
            .filter({ hasText: wallName });
        await expect(earlier).toContainText(
            `Presenting ${from ? 'Release ' + from : 'an earlier release'} to a session`
        );
        await earlier.getByRole('button', { name: 'Switch now…' }).click();
        const confirm = author.getByRole('alertdialog', { name: 'Interrupt the session?' });
        await expect(confirm).toContainText(
            `Switching restarts it on Release ${to} at slide 1, as a new session.`
        );
        await confirm.getByRole('button', { name: 'Switch now', exact: true }).click();

        // The room is asked, and nothing changes before it answers.
        const card = gallery.getByRole('alertdialog', { name: 'Admin Test wants the display' });
        await expect(card).toBeVisible({ timeout: 15_000 });
        await expect(card).toContainText(
            `Release ${to} replaces ${from ? 'Release ' + from : 'the release showing now'}, restarting at slide 1.`
        );
        expect((await walls.findOne({ wallId: ownershipWallId }))?.boundCommitId).toBe(
            publicCommitId
        );

        // The room keeps it: the dialog that asked says so, and stays open to ask again.
        await card.getByRole('button', { name: 'Keep the display' }).click();
        await expect(confirm.getByRole('alert')).toHaveText(
            'The room kept the display. Nothing changed.',
            { timeout: 15_000 }
        );
        expect((await walls.findOne({ wallId: ownershipWallId }))?.boundCommitId).toBe(
            publicCommitId
        );
        await confirm.getByRole('button', { name: 'Switch now', exact: true }).click();
        await expect(card).toBeVisible({ timeout: 15_000 });
        await expect(confirm.getByRole('alert')).toHaveCount(0);
        await card.getByRole('button', { name: 'Hand over the display' }).click();
        await expect(author.getByText(`${wallName} switched to Release ${to}.`)).toBeVisible({
            timeout: 15_000
        });
        await expect
            .poll(async () => (await walls.findOne({ wallId: ownershipWallId }))?.boundCommitId)
            .toBe(newer.toHexString());
        await expect(earlier).toHaveCount(0);

        // Leave the wall idle for the specs that follow.
        await clearWall(gallery, ownershipWallId);
    } finally {
        await publish(new ObjectId(publicCommitId));
        await commits.deleteOne({ _id: newer });
        // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
        await harnessDatabase.collection('versions').deleteOne({ _id: newer });
        await galleryContext.close();
        await wallContext.close();
        await authorContext.close();
    }
});

/**
 * The version record Save version writes for a snapshot that holds the version's id. The code it
 * sits on, if any, is already built.
 */
async function savedVersion(db: Db, project: string, snapshot: ObjectId, source: string | null) {
    // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
    const counter = await db
        .collection<{ _id: string; last: number }>('versionSequences')
        .findOneAndUpdate(
            { _id: project },
            { $inc: { last: 1 } },
            { upsert: true, returnDocument: 'after' }
        );
    // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
    await db.collection('versions').insertOne({
        _id: snapshot,
        _version: 2,
        number: counter!.last,
        parents: [],
        configuration: { version: 0, value: { sdk: 1, schedules: {} } },
        projectId: project,
        branch: '',
        kind: 'save',
        git: false,
        message: 'Saved ' + snapshot.toHexString(),
        authorEmail: readHarnessManifest().actors.user_admin!.email,
        snapshots: [{ stageId: 'main', commitId: snapshot.toHexString() }],
        sourceCommit: source,
        build: { status: 'passed' },
        createdAt: Date.now()
    });
}

/**
 * A saved version of a project with its pinned release, as Publish leaves them, so it can be tried
 * on a display. Returns the version's id, the release's build and a cleanup.
 */
async function pinnedVersion(db: Db, project: string) {
    const commit = new ObjectId();
    const id = commit.toHexString();
    const sdk = readFileSync('packages/sdk/index.js', 'utf8').replaceAll(/^export /gm, '');
    const bundle = Buffer.from(
        JSON.stringify({
            sdk: 1,
            commit: 'b'.repeat(40),
            configVersion: 0,
            schedules: {},
            programs: [{ kind: 'slide', name: 'Atlas', code: sdk }]
        })
    );
    const artifact = createHash('sha256').update(bundle).digest('hex');
    const key = 'workspaces/' + project + '/objects/' + artifact;
    // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
    const collection = <T extends Document>(name: string) => db.collection<T>(name);
    await collection<{ _id: string }>('workspaceObjects').updateOne(
        { _id: key },
        { $setOnInsert: { data: bundle.toString('base64') } },
        { upsert: true }
    );
    await savedVersion(db, project, commit, 'b'.repeat(40));
    await collection('commits').insertOne({
        _id: commit,
        stageId: 'main',
        projectId: new ObjectId(project),
        message: 'Try-out ' + id,
        versionId: id,
        isMutableHead: false,
        isAutoSave: false,
        createdAt: Date.now(),
        _version: 3,
        content: {
            slides: [
                {
                    id: 'Europe',
                    name: 'Europe',
                    order: 0,
                    program: { kind: 'slide', name: 'Atlas', cue: 'Europe' },
                    layers: []
                }
            ]
        }
    });
    await collection<Document & { _id: string }>('workspaceReleases').insertOne({
        _id: id,
        project,
        stage: 'main',
        source: 'b'.repeat(40),
        configVersion: 0,
        artifact,
        tasks: [],
        backend: false,
        created: new Date()
    });
    return {
        id,
        artifact,
        remove: async () => {
            await collection<{ _id: string }>('workspaceReleases').deleteOne({ _id: id });
            await collection('commits').deleteOne({ _id: commit });
            await collection('versions').deleteOne({ _id: commit });
        }
    };
}

// GAL-47, decision 5: *Try on the display* never replaces a Gallery presentation unasked. The room
// is asked; it keeps the display or hands it over, and the try-out then gives it back.
test('Try on the display asks the room before replacing a Gallery presentation (GAL-47)', async ({
    browser,
    harnessDatabase
}) => {
    test.setTimeout(120_000);
    const manifest = readHarnessManifest();
    const { ownershipWallId, convergenceProjectId } = manifest.fixtures;
    // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
    const walls = harnessDatabase.collection<{
        wallId: string;
        boundSource?: string | null;
        boundProjectId?: string | null;
        bindingRevision?: number;
    }>('walls');
    const version = await pinnedVersion(harnessDatabase, convergenceProjectId);
    const galleryContext = await newContext(browser, manifest);
    await installDeviceIdentity(galleryContext, {
        kind: 'gallery',
        device: manifest.devices.dev_gallery_ownership,
        wallId: ownershipWallId
    });
    const wallContext = await newContext(browser, manifest);
    await installDeviceIdentity(wallContext, {
        kind: 'wall',
        device: manifest.devices.dev_wall_ownership,
        wallId: ownershipWallId
    });
    const authorContext = await newContext(browser, manifest, {
        storageState: actorStorageState('user_admin')
    });
    try {
        const screen = await wallContext.newPage();
        await screen.goto(`/wall?w=${ownershipWallId}&c=0&r=0`);
        await waitForWallBusReady(screen);
        const gallery = await galleryContext.newPage();
        await openGallery(gallery, ownershipWallId);
        await clearWall(gallery, ownershipWallId);
        await expect(gallery.getByText('Presenting', { exact: true })).toHaveCount(0, {
            timeout: 10_000
        });
        await gallery.reload();
        await openGallery(gallery, ownershipWallId);
        await showProject(gallery, { hasText: PUBLIC_PROJECT });
        await expect(gallery.getByText('Presenting', { exact: true }).first()).toBeVisible({
            timeout: 20_000
        });
        const presenting = await walls.findOne({ wallId: ownershipWallId });
        expect(presenting?.boundSource).toBe('gallery');

        const author = await authorContext.newPage();
        const tryOn = async () => {
            const wall = await walls.findOne({ wallId: ownershipWallId });
            const response = await author.request.post(
                '/api/projects/' + convergenceProjectId + '/workspace/wall-preview',
                {
                    headers: { 'x-vizzy-workspace': '1' },
                    data: {
                        wall: ownershipWallId,
                        revision: wall?.bindingRevision ?? 0,
                        commit: version.id,
                        slide: 'Europe',
                        artifact: version.artifact
                    },
                    timeout: 60_000
                }
            );
            return { status: response.status(), body: await response.json() };
        };
        const card = gallery.getByRole('alertdialog', { name: 'Admin Test wants the display' });

        // The room keeps it: nothing changes and the author is told why.
        const kept = tryOn();
        await expect(card).toBeVisible({ timeout: 15_000 });
        expect((await walls.findOne({ wallId: ownershipWallId }))?.boundSource).toBe('gallery');
        await card.getByRole('button', { name: 'Keep the display' }).click();
        expect(await kept).toEqual({
            status: 409,
            body: { error: 'The room kept the display. Nothing changed.' }
        });
        expect(await walls.findOne({ wallId: ownershipWallId })).toMatchObject({
            boundSource: 'gallery',
            boundProjectId: presenting?.boundProjectId
        });

        // The room hands it over: the try-out shows, then gives the presentation back.
        const handed = tryOn();
        await expect(card).toBeVisible({ timeout: 15_000 });
        await card.getByRole('button', { name: 'Hand over the display' }).click();
        const shown = await handed;
        expect(shown.status).toBe(200);
        expect(await walls.findOne({ wallId: ownershipWallId })).toMatchObject({
            boundSource: 'live',
            boundProjectId: convergenceProjectId
        });
        // The HTTP response and the Gallery's socket can arrive in either order.
        // Observe both transitions in the room before sending a launch-scoped End.
        const badge = gallery.getByText('Presenting', { exact: true });
        await expect(badge).toHaveCount(0);
        const wall = await walls.findOne({ wallId: ownershipWallId });
        const ended = await author.request.post(
            '/api/projects/' + convergenceProjectId + '/workspace/wall-preview',
            {
                headers: { 'x-vizzy-workspace': '1' },
                data: {
                    wall: ownershipWallId,
                    revision: wall?.bindingRevision ?? 0,
                    commit: version.id,
                    slide: 'Europe',
                    artifact: version.artifact,
                    token: shown.body.token
                }
            }
        );
        expect(ended.status()).toBe(200);
        await expect
            .poll(() => walls.findOne({ wallId: ownershipWallId }))
            .toMatchObject({ boundSource: 'gallery', boundProjectId: presenting?.boundProjectId });
        await expect(badge.first()).toBeVisible();
        // Leave the wall idle for the specs that follow.
        await clearWall(gallery, ownershipWallId);
        await expect
            .poll(async () => (await walls.findOne({ wallId: ownershipWallId }))?.boundProjectId)
            .toBeFalsy();
    } finally {
        await version.remove();
        await galleryContext.close();
        await wallContext.close();
        await authorContext.close();
    }
});
