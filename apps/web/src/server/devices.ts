import '@tanstack/react-start/server-only';
import type { PublicDoc } from '@repo/db/collections';
import type { DeviceDocument } from '@repo/db/documents';

import { logAuditSuccess } from '~/server/audit';
import { dbCol } from '~/server/collections';

const ALGO: EcKeyImportParams & EcdsaParams = {
    name: 'ECDSA',
    namedCurve: 'P-256',
    hash: 'SHA-256'
};

function fromBase64Url(input: string): Uint8Array {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const binary = Buffer.from(padded, 'base64');
    return new Uint8Array(binary);
}

async function verifySignature(publicKeyJwkJson: string, id: string, signature: string) {
    const pub = JSON.parse(publicKeyJwkJson) as JsonWebKey;
    const key = await crypto.subtle.importKey('jwk', pub, ALGO, false, ['verify']);
    const rawSigBytes = fromBase64Url(signature);
    const sigBytes = new Uint8Array(rawSigBytes.byteLength);
    sigBytes.set(rawSigBytes);
    const data = new TextEncoder().encode(id);
    return crypto.subtle.verify(ALGO, key, sigBytes, data);
}

function buildDeviceActorId(id: unknown): string | null {
    if (typeof id !== 'string') return null;
    const normalized = id.trim();
    if (!normalized) return null;
    return `device:${normalized}`;
}

export async function ensureDeviceByPublicKey(input: {
    publicKey: string;
    kind: DeviceDocument['kind'];
}): Promise<PublicDoc<DeviceDocument>> {
    const publicKey = input.publicKey.trim();
    if (!publicKey) throw new Error('Device public key is required');

    const now = Date.now();
    const existing = await dbCol.devices.findOne({ publicKey });
    if (existing) {
        await dbCol.devices.touchLastSeen(existing.id);
        const actorId = buildDeviceActorId(existing.id);
        if (actorId) {
            await logAuditSuccess({
                action: 'DEVICE_SEEN',
                actorId,
                resourceType: 'device',
                resourceId: existing.id,
                changes: {
                    kind: input.kind,
                    status: existing.status,
                    wallId: existing.assignedWallId ?? null
                }
            });
        }
        return { ...existing, lastSeenAt: now, updatedAt: now };
    }

    const created = await dbCol.devices.insert({
        publicKey,
        kind: input.kind,
        status: 'pending' as const,
        assignedWallId: null,
        lastSeenAt: now
    });
    await logAuditSuccess({
        action: 'DEVICE_CREATED',
        resourceType: 'device',
        resourceId: created.id,
        changes: { kind: input.kind, status: 'pending' }
    });
    return created;
}

export async function adminEnrollDeviceBySignature(input: {
    id: string;
    signature: string;
    kind?: DeviceDocument['kind'];
    wallId: string;
    assignedBy: string;
}) {
    const id = input.id.trim();
    const signature = input.signature.trim();
    const wallId = input.wallId.trim();
    if (!/^[a-f\d]{24}$/i.test(id) || !signature || !wallId)
        return { ok: false, message: 'Scan the enrolment code shown on the device.' } as const;

    const device = await dbCol.devices.findById(id);
    if (!device)
        return {
            ok: false,
            message:
                'Device not found. Check both devices use the same Vizzy installation and reload the screen.'
        } as const;
    if (input.kind && device.kind !== input.kind)
        return {
            ok: false,
            message: 'Device type changed. Reload the screen and scan its new code.'
        } as const;
    if (device.status === 'revoked')
        return {
            ok: false,
            message: 'This device was revoked. Contact an administrator.'
        } as const;
    if (device.assignedWallId || device.status === 'active') {
        return {
            ok: false,
            message: 'Already enrolled. Reload the device to reconnect it.'
        } as const;
    }

    const valid = await verifySignature(String(device.publicKey ?? ''), id, signature).catch(
        () => false
    );
    if (!valid)
        return {
            ok: false,
            message:
                'The signature does not match this device. Reload the screen and scan its new code.'
        } as const;

    const now = Date.now();
    const result = await dbCol.devices.enroll(device.id, {
        assignedWallId: wallId,
        assignedBy: input.assignedBy,
        assignedAt: now
    });
    if (!result)
        return {
            ok: false,
            message: 'Device status changed during enrolment. Refresh the device list.'
        } as const;
    await logAuditSuccess({
        action: 'DEVICE_ENROLLED',
        actorId: input.assignedBy,
        resourceType: 'device',
        resourceId: id,
        projectId: null,
        changes: { wallId, kind: device.kind, status: 'active' }
    });
    return { ok: true, device: result } as const;
}

export async function adminListDevices(): Promise<PublicDoc<DeviceDocument>[]> {
    return dbCol.devices.find({}, { sort: { updatedAt: -1 } });
}

export async function markDeviceDisconnectedById(id: string) {
    const normalized = id.trim();
    if (!normalized) return;
    await dbCol.devices.touchLastSeen(normalized);
}
