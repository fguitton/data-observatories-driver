import { ObjectId } from 'mongodb';
import QRCode from 'qrcode';

import {
    actorStorageState,
    installDeviceIdentity,
    readHarnessManifest,
    waitForWallBusReady
} from '../support/harness';
import { expect, test, type Page } from '../support/test';

type DeviceHandshakeOutcome =
    | 'accepted'
    | 'pending'
    | 'rejected'
    | 'server-assigned'
    | 'no-decision';

function observeDeviceHandshake(
    page: Page,
    safeAssignedWallId?: string
): Promise<DeviceHandshakeOutcome> {
    return new Promise((resolve) => {
        let settled = false;
        let ceiling: ReturnType<typeof setTimeout> | undefined;
        const finish = (outcome: DeviceHandshakeOutcome) => {
            if (settled) return;
            settled = true;
            if (ceiling) clearTimeout(ceiling);
            resolve(outcome);
        };

        page.on('websocket', (socket) => {
            if (!new URL(socket.url()).pathname.endsWith('/bus')) return;
            socket.on('framereceived', ({ payload }) => {
                if (typeof payload !== 'string') return;
                try {
                    const message = JSON.parse(payload) as { type?: string; wallId?: string };
                    if (message.type === 'auth_denied') finish('rejected');
                    if (message.type === 'device_enrollment') finish('pending');
                    if (
                        message.type === 'wall_binding_status' &&
                        safeAssignedWallId &&
                        message.wallId === safeAssignedWallId
                    ) {
                        finish('server-assigned');
                    } else if (
                        message.type === 'wall_binding_status' ||
                        message.type === 'hydrate'
                    ) {
                        finish('accepted');
                    }
                } catch {
                    // Binary or non-protocol frames are irrelevant to the handshake decision.
                }
            });
            socket.on('close', () => finish('rejected'));
        });

        ceiling = setTimeout(() => finish('no-decision'), 10_000);
    });
}

test('a pending wall remains in the enrollment posture', async ({ context, page }) => {
    const manifest = readHarnessManifest();
    await installDeviceIdentity(context, {
        kind: 'wall',
        device: manifest.devices.dev_wall_pending,
        wallId: manifest.fixtures.wallId
    });

    await page.goto(`/wall?w=${manifest.fixtures.wallId}&c=0&r=0`);
    await waitForWallBusReady(page);

    await expect(
        page.getByText('Screen not set up. A facility operator can scan this code to set it up.')
    ).toBeVisible();
    // The code is drawn in muted text, straight on the stage (decision 96).
    const code = page.getByAltText('Enrolment code');
    await expect(code).toBeVisible();
    await expect(code).toHaveAttribute('src', /^data:image\/png;base64,/);
    await expect(code).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(page.getByText('Visual harness', { exact: false })).toBeHidden();
});

// Replace only the camera. The browser still draws the signed QR, decodes it
// using the shipped scanner and submits it through the operator's real session.
async function openScanner(operator: Page, wall: string) {
    await operator.context().grantPermissions(['camera']);
    await operator.addInitScript(() => {
        navigator.mediaDevices.getUserMedia = async () => {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 640;
            const ctx = canvas.getContext('2d')!;
            setInterval(() => {
                ctx.fillStyle = '#111';
                ctx.fillRect(0, 0, 640, 640);
                const code = document.querySelector<HTMLImageElement>('#test-camera');
                if (code?.naturalWidth) ctx.drawImage(code, 70, 70, 500, 500);
            }, 100);
            return canvas.captureStream(10);
        };
    });
    await operator.goto('/admin/walls/' + wall);
    await operator.getByRole('button', { name: 'Enrol devices' }).first().click();
    const dialog = operator.getByRole('dialog');
    await expect(dialog.locator('video')).toBeVisible();
    return dialog;
}

async function showCode(operator: Page, src: string) {
    await operator.evaluate((value) => {
        const img = document.querySelector<HTMLImageElement>('#test-camera') ?? new Image();
        img.id = 'test-camera';
        img.hidden = true;
        img.src = value;
        document.body.append(img);
    }, src);
}

test('a scanner opened before a new screen can retry and the screen rejoins after a missed reboot', async ({
    browser,
    page,
    harnessDatabase,
    browserName
}) => {
    test.skip(browserName !== 'chromium', 'Synthetic camera stream and permission grant');
    const wall = readHarnessManifest().fixtures.galleryWallId;
    const operator = await browser.newPage({ storageState: actorStorageState('user_operator') });
    let deviceId: string | undefined;
    try {
        const dialog = await openScanner(operator, wall);
        // Lose just the approval notification. The next connection must clear
        // the QR even when there is no presentation playing on this display.
        await page.routeWebSocket('**/bus', (socket) => {
            const server = socket.connectToServer();
            server.onMessage((data) => {
                if (typeof data === 'string' && data.startsWith('{')) {
                    const message = JSON.parse(data);
                    if (message.type === 'device_enrollment') deviceId = message.id;
                    if (message.type === 'reboot') {
                        void socket.close();
                        return;
                    }
                }
                socket.send(data);
            });
        });
        await page.goto('/wall?w=' + wall + '&c=0&r=0');
        const code = page.getByAltText('Enrolment code');
        await expect(code).toBeVisible();
        expect(deviceId).toBeTruthy();
        const image = await code.screenshot();
        // A well-formed but invalid signature must reach the gateway and give
        // the operator a specific reason, without assigning the pending device.
        await showCode(
            operator,
            await QRCode.toDataURL(JSON.stringify({ did: deviceId, sig: 'A'.repeat(86) }), {
                width: 500,
                color: { dark: '#ffffff', light: '#111111' }
            })
        );
        await expect(dialog.getByRole('status')).toContainText('signature does not match');
        await expect(code).toBeVisible();
        let attempts = 0;
        await operator.route('**/_serverFn/**', (route) => {
            if (route.request().method() === 'POST' && ++attempts === 1)
                return route.abort('connectionfailed');
            return route.continue();
        });
        await showCode(operator, 'data:image/png;base64,' + image.toString('base64'));
        await expect(dialog.getByRole('status')).toContainText('could not confirm');
        await expect(code).toBeVisible();
        const media = page.waitForResponse('**/api/wall/media-cookie');
        await dialog.getByRole('button', { name: /^Retry / }).click();
        await expect(dialog.getByRole('status')).toContainText('Enrolled.');
        expect((await media).status()).toBe(204);
        await expect(code).toBeHidden();
        expect(attempts).toBe(2);
        await page.reload();
        await waitForWallBusReady(page);
        await expect(code).toBeHidden();
        await page.goto('/wall?w=' + readHarnessManifest().fixtures.wallId + '&c=0&r=0');
        await expect(page.getByText(/enrolled on another display/)).toBeVisible();
    } finally {
        await operator.close();
        await page.close();
        if (deviceId) {
            // oxlint-disable-next-line repo/no-direct-db-collection -- Remove only this test browser's identity.
            await harnessDatabase.collection('devices').deleteOne({ _id: new ObjectId(deviceId) });
        }
    }
});

test('a revoked wall device is rejected before runtime registration', async ({ context, page }) => {
    const manifest = readHarnessManifest();
    await installDeviceIdentity(context, {
        kind: 'wall',
        device: manifest.devices.dev_wall_revoked,
        wallId: manifest.fixtures.wallId
    });
    const outcome = observeDeviceHandshake(page);

    await page.goto(`/wall?w=${manifest.fixtures.wallId}&c=0&r=0`);

    const actual = await outcome;
    expect(actual).toBe('rejected');
});

test('an enrolled controller cannot select a wall outside its server assignment', async ({
    context,
    page
}) => {
    const manifest = readHarnessManifest();
    await installDeviceIdentity(context, {
        kind: 'controller',
        device: manifest.devices.dev_controller_active,
        wallId: manifest.fixtures.controllerWallId
    });
    const outcome = observeDeviceHandshake(page, manifest.fixtures.galleryWallId);

    await page.goto(`/controller?w=${manifest.fixtures.controllerWallId}&c=0&r=0`);

    const actual = await outcome;
    const safelyScoped = actual === 'rejected' || actual === 'server-assigned';
    expect(safelyScoped).toBe(true);
});

test('a screen forgotten in Operations shows a new enrolment code, live and after a reload', async ({
    browser,
    page,
    harnessDatabase
}) => {
    const wall = readHarnessManifest().fixtures.galleryWallId;
    // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
    const devices = harnessDatabase.collection('devices');
    const enrolments: string[] = [];
    page.on('websocket', (socket) => {
        if (!new URL(socket.url()).pathname.endsWith('/bus')) return;
        socket.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return;
            const message = JSON.parse(payload) as { type?: string; id?: string };
            if (message.type === 'device_enrollment' && message.id) enrolments.push(message.id);
        });
    });
    const operator = await browser.newPage({ storageState: actorStorageState('user_operator') });
    try {
        // A fresh browser makes its own identity and asks to be enrolled.
        await page.goto('/wall?w=' + wall + '&c=0&r=0');
        const code = page.getByAltText('Enrolment code');
        await expect(code).toHaveAttribute('src', /^data:image\/png;base64,/);
        const first = enrolments.at(-1)!;
        const enrolled = await devices.updateOne(
            { _id: new ObjectId(first), status: 'pending' },
            {
                $set: {
                    status: 'active',
                    assignedWallId: wall,
                    assignedBy: 'e2e',
                    assignedAt: Date.now()
                }
            }
        );
        expect(enrolled.modifiedCount).toBe(1);
        await page.reload();
        await waitForWallBusReady(page);
        await expect(code).toBeHidden();

        await operator.goto('/admin/walls/' + wall);
        const row = operator.getByRole('listitem').filter({ hasText: first.slice(-6) });
        await row.getByRole('button', { name: /^Actions for / }).click();
        await operator.getByRole('menuitem', { name: 'Forget device' }).click();
        await operator.getByRole('button', { name: 'Forget device' }).click();
        await expect(operator.getByText(/forgotten$/)).toBeVisible();

        // The gateway drops the forgotten screen; on reconnecting it is a new device.
        await expect(code).toHaveAttribute('src', /^data:image\/png;base64,/);
        await expect(page.getByRole('alert')).toBeHidden();
        const second = enrolments.at(-1)!;
        expect(second).not.toBe(first);
        await expect(page.getByText(second.slice(-6), { exact: true })).toBeVisible();

        await page.reload();
        await expect(code).toHaveAttribute('src', /^data:image\/png;base64,/);
        await expect(page.getByText(second.slice(-6), { exact: true })).toBeVisible();
        await expect(page.getByText('This screen’s identity can’t be read')).toBeHidden();
    } finally {
        await operator.close();
        const ids = [...new Set(enrolments)].map((id) => new ObjectId(id));
        // oxlint-disable-next-line repo/no-direct-db-collection -- Remove only this test browser's identities.
        await devices.deleteMany({ _id: { $in: ids } });
    }
});

test('a screen forgotten while it shows its code gets a new code without a reload', async ({
    browser,
    page,
    harnessDatabase
}) => {
    const wall = readHarnessManifest().fixtures.galleryWallId;
    // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
    const devices = harnessDatabase.collection('devices');
    const enrolments: string[] = [];
    page.on('websocket', (socket) => {
        if (!new URL(socket.url()).pathname.endsWith('/bus')) return;
        socket.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return;
            const message = JSON.parse(payload) as { type?: string; id?: string };
            if (message.type === 'device_enrollment' && message.id) enrolments.push(message.id);
        });
    });
    const operator = await browser.newPage({ storageState: actorStorageState('user_operator') });
    try {
        await page.goto('/wall?w=' + wall + '&c=0&r=0');
        await expect(page.getByAltText('Enrolment code')).toBeVisible();
        const first = enrolments.at(-1)!;
        await expect(page.getByText(first.slice(-6), { exact: true })).toBeVisible();

        await operator.goto('/admin/devices');
        const row = operator.getByRole('row').filter({ hasText: first.slice(-6) });
        await row.getByRole('button', { name: /^Actions for / }).click();
        await operator.getByRole('menuitem', { name: 'Forget device' }).click();
        await operator.getByRole('button', { name: 'Forget device' }).click();
        await expect(operator.getByText(/forgotten$/)).toBeVisible();

        // The old code names a device that no longer exists; the screen must not keep it.
        await expect(page.getByText(first.slice(-6), { exact: true })).toBeHidden();
        const second = enrolments.at(-1)!;
        expect(second).not.toBe(first);
        await expect(page.getByText(second.slice(-6), { exact: true })).toBeVisible();
    } finally {
        await operator.close();
        const ids = [...new Set(enrolments)].map((id) => new ObjectId(id));
        // oxlint-disable-next-line repo/no-direct-db-collection -- Remove only this test browser's identities.
        await devices.deleteMany({ _id: { $in: ids } });
    }
});

test('a screen whose browser cleared its key store asks to be enrolled again', async ({
    page,
    harnessDatabase
}) => {
    const wall = readHarnessManifest().fixtures.galleryWallId;
    const enrolments: string[] = [];
    page.on('websocket', (socket) => {
        socket.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return;
            const message = JSON.parse(payload) as { type?: string; id?: string };
            if (message.type === 'device_enrollment' && message.id) enrolments.push(message.id);
        });
    });
    try {
        await page.goto('/wall?w=' + wall + '&c=0&r=0');
        await expect(page.getByAltText('Enrolment code')).toBeVisible();
        const first = enrolments.at(-1)!;
        // Site storage settings can clear IndexedDB and keep localStorage.
        await page.evaluate(
            () =>
                new Promise((resolve, reject) => {
                    const request = indexedDB.deleteDatabase('vizzy-device-identities');
                    request.onsuccess = resolve;
                    request.onerror = reject;
                })
        );
        await page.reload();
        await expect(page.getByAltText('Enrolment code')).toBeVisible();
        await expect(page.getByRole('alert')).toBeHidden();
        expect(enrolments.at(-1)).not.toBe(first);
    } finally {
        const ids = [...new Set(enrolments)].map((id) => new ObjectId(id));
        // oxlint-disable-next-line repo/no-direct-db-collection -- Remove only this test browser's identities.
        await harnessDatabase.collection('devices').deleteMany({ _id: { $in: ids } });
    }
});
