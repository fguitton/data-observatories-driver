'use client';

export type DeviceKind = 'wall' | 'gallery' | 'controller';

export interface DeviceIdentity {
    publicKey: string;
    signPayload: (payload: string) => Promise<string>;
}

const ALGO: EcKeyImportParams & EcdsaParams = {
    name: 'ECDSA',
    namedCurve: 'P-256',
    hash: 'SHA-256'
};

function toBase64Url(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function resolveDeviceSalt(): string {
    try {
        const url = new URL(window.location.href);
        const display = url.searchParams.get('d')?.trim() ?? '';
        const col = url.searchParams.get('c')?.trim() ?? '';
        const row = url.searchParams.get('r')?.trim() ?? '';
        const wallId = url.searchParams.get('w')?.trim() ?? '';
        const posComp = `c${col}r${row}_${wallId}`;
        if (!display) return `${posComp}_default`;
        const normalized = display.toLowerCase().replace(/[^a-z0-9_-]/g, '');
        return normalized.length > 0
            ? `${posComp}_${normalized.slice(0, 64)}`
            : `${posComp}_default`;
    } catch {
        return 'default';
    }
}

// A physical browser profile represents one device per role. The local dashboard
// deliberately runs many tiles in one profile. Preserve distinct legacy slots too.
function slotFor(kind: DeviceKind) {
    const prefix = `vizzy_device_identity_${kind}_`;
    const salt = resolveDeviceSalt();
    const exact = prefix + salt;
    if (salt.endsWith('_vizzydev')) return { slot: exact, legacy: exact };
    const keys = Object.keys(localStorage).filter(
        (key) => key.startsWith(prefix) && !key.endsWith('_vizzydev')
    );
    if (keys.length > 1) {
        if (!keys.includes(exact))
            throw Error('Several identities exist. Open the original device address.');
        return { slot: exact, legacy: exact };
    }
    const legacy = keys[0] ?? exact;
    return { slot: kind, legacy };
}

type StoredIdentity = { v: 2; pub: JsonWebKey; key: CryptoKey };

async function openDatabase() {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('vizzy-device-identities', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('devices');
        request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => db.close();
            resolve(db);
        };
        request.onerror = () => reject(request.error);
    });
}

function record(db: IDBDatabase, slot: string, change?: StoredIdentity | null) {
    return new Promise<StoredIdentity | undefined>((resolve, reject) => {
        const tx = db.transaction('devices', change === undefined ? 'readonly' : 'readwrite');
        const store = tx.objectStore('devices');
        const request = store.get(slot);
        request.onsuccess = () => {
            if (change === null) store.delete(slot);
            else if (change && request.result === undefined) store.add(change, slot);
        };
        tx.oncomplete = () => resolve(request.result ?? change ?? undefined);
        tx.onabort = () => reject(tx.error);
    });
}

async function verifyPair(value: StoredIdentity) {
    if (
        value.v !== 2 ||
        !value.key ||
        value.key.extractable ||
        value.key.type !== 'private' ||
        !value.pub ||
        value.pub.d
    )
        throw Error('Unsupported device identity');
    const publicKey = await crypto.subtle.importKey('jwk', value.pub, ALGO, false, ['verify']);
    const probe = crypto.getRandomValues(new Uint8Array(32));
    const signature = await crypto.subtle.sign(ALGO, value.key, probe);
    if (!(await crypto.subtle.verify(ALGO, publicKey, signature, probe)))
        throw Error('Device keys do not match');
}

async function loadIdentity(kind: DeviceKind) {
    const { slot, legacy } = slotFor(kind);
    const db = await openDatabase();
    try {
        const raw = localStorage.getItem(legacy);
        const old = raw === null ? undefined : JSON.parse(raw);
        if (raw !== null && old?.v !== 1 && old?.v !== 2) throw Error('Unknown device version');
        // Markers prevent older clients regenerating a private key after an upgrade.
        const id = old?.v === 2 && old.slot === legacy ? legacy : slot;
        if (old?.v === 2 && old.slot !== id && old.slot !== kind)
            throw Error('Unknown device slot');
        const selected = old?.v === 2 ? old.slot : id;
        let stored = await record(db, selected);
        if (!stored) {
            if (old?.v === 2) throw Error('Device store missing');
            let candidate: StoredIdentity;
            if (old) {
                candidate = {
                    v: 2,
                    pub: old.pub,
                    key: await crypto.subtle.importKey('jwk', old.priv, ALGO, false, ['sign'])
                };
            } else {
                const pair = await crypto.subtle.generateKey(ALGO, false, ['sign', 'verify']);
                candidate = {
                    v: 2,
                    pub: await crypto.subtle.exportKey('jwk', pair.publicKey),
                    key: pair.privateKey
                };
            }
            await verifyPair(candidate);
            // The transaction elects one winner even on simultaneous first loads.
            await record(db, selected, candidate);
            stored = await record(db, selected);
        }
        if (!stored) throw Error('Device identity was not persisted');
        await verifyPair(stored);
        const publicKey = JSON.stringify(stored.pub);
        if (old?.v === 1 && JSON.stringify(old.pub) !== publicKey)
            throw Error('Conflicting enrolled keys');
        if (localStorage.getItem(legacy) === raw)
            localStorage.setItem(legacy, JSON.stringify({ v: 2, slot: selected }));
        return {
            publicKey,
            signPayload: async (payload: string) =>
                toBase64Url(
                    new Uint8Array(
                        await crypto.subtle.sign(
                            ALGO,
                            stored.key,
                            new TextEncoder().encode(payload)
                        )
                    )
                )
        };
    } finally {
        db.close();
    }
}

const identityCache = new Map<string, Promise<DeviceIdentity>>();
const failures = new Map<DeviceKind, string>();
const listeners = new Set<() => void>();
export function observeIdentity(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
export const identityFailure = (kind: DeviceKind) => failures.get(kind);

export function getOrCreateDeviceIdentity(kind: DeviceKind): Promise<DeviceIdentity> {
    const cacheKey = kind + ':' + resolveDeviceSalt();
    const cached = identityCache.get(cacheKey);
    if (cached) return cached;
    const pending = loadIdentity(kind).catch((error) => {
        identityCache.delete(cacheKey);
        failures.set(
            kind,
            !window.isSecureContext || !window.crypto?.subtle
                ? 'Open this device over HTTPS in a browser that supports secure device keys.'
                : 'Check browser storage and the Vizzy version, then reload. If this browser has several devices, use the original address.'
        );
        for (const notify of listeners) notify();
        throw error;
    });
    identityCache.set(cacheKey, pending);
    return pending;
}

// Explicit recovery only. Do not erase a newer installation's records on rollback.
export async function forgetBrokenIdentity(kind: DeviceKind) {
    if (!failures.has(kind)) return;
    const { slot, legacy } = slotFor(kind);
    const raw = localStorage.getItem(legacy);
    let parsed;
    try {
        parsed = raw && JSON.parse(raw);
    } catch {
        /* Unreadable legacy record */
    }
    if (parsed?.v && ![1, 2].includes(parsed.v))
        throw Error('Update Vizzy before replacing this identity.');
    const db = await openDatabase();
    try {
        const id = parsed?.slot === legacy || parsed?.slot === kind ? parsed.slot : slot;
        const previous = await record(db, id);
        if (previous && previous.v !== 2)
            throw Error('Update Vizzy before replacing this identity.');
        await record(db, id, null);
        localStorage.removeItem(legacy);
    } finally {
        db.close();
    }
}
