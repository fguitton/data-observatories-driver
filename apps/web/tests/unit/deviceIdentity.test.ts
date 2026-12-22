import { afterEach, beforeEach, expect, test } from 'bun:test';

// The browser surfaces the device identity relies on: storage, a secure context and the
// address. Keys stay real Web Crypto keys; IndexedDB is a small in-memory stand-in.
type Mode = { open: 'ok' | 'error'; writes: 'ok' | 'refused' };
let mode: Mode;
let databases: Map<string, Map<string, unknown>>;
let storage: Map<string, string>;

function fire(target: Record<string, any>, event: string) {
    setTimeout(() => target[event]?.());
}

function fakeIndexedDB() {
    return {
        open(name: string) {
            const request: Record<string, any> = {};
            setTimeout(() => {
                if (mode.open === 'error') {
                    request.error = new DOMException('Blocked', 'UnknownError');
                    return request.onerror?.();
                }
                const fresh = !databases.has(name);
                const stores = databases.get(name) ?? new Map<string, unknown>();
                databases.set(name, stores);
                const db = {
                    createObjectStore: () => ({}),
                    close() {},
                    transaction() {
                        const tx: Record<string, any> = { error: null };
                        let aborted = false;
                        let open = 0;
                        const settle = () => {
                            if (--open === 0) fire(tx, aborted ? 'onabort' : 'oncomplete');
                        };
                        tx.objectStore = () => ({
                            get(key: string) {
                                const req: Record<string, any> = {};
                                open++;
                                setTimeout(() => {
                                    req.result = stores.get(key);
                                    try {
                                        req.onsuccess?.();
                                    } catch (error) {
                                        aborted = true;
                                        tx.error = error;
                                    }
                                    settle();
                                });
                                return req;
                            },
                            add(value: unknown, key: string) {
                                if (mode.writes === 'refused')
                                    throw new DOMException('No keys here', 'DataCloneError');
                                stores.set(key, value);
                            },
                            delete(key: string) {
                                stores.delete(key);
                            }
                        });
                        return tx;
                    }
                };
                request.result = db;
                if (fresh) request.onupgradeneeded?.();
                request.onsuccess?.();
            });
            return request;
        }
    };
}

let loads = 0;
async function freshModule(href: string, secure = true) {
    Object.assign(globalThis, {
        window: { isSecureContext: secure, crypto: globalThis.crypto, location: { href } },
        localStorage: new Proxy(
            {
                getItem: (key: string) => storage.get(key) ?? null,
                setItem: (key: string, value: string) => storage.set(key, String(value)),
                removeItem: (key: string) => storage.delete(key)
            },
            {
                ownKeys: () => [...storage.keys()],
                getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true })
            }
        ),
        indexedDB: fakeIndexedDB()
    });
    // A new page load: the identity module keeps its cache and failures per page.
    return import(`../../src/lib/deviceIdentity.ts?load=${++loads}`) as Promise<
        typeof import('../../src/lib/deviceIdentity')
    >;
}

const refused = (page: { getOrCreateDeviceIdentity: (kind: 'wall') => Promise<unknown> }) =>
    page.getOrCreateDeviceIdentity('wall').then(
        () => false,
        () => true
    );

const wallAt = (c: number) => `https://vizzy.test/wall?w=lab&c=${c}&r=0`;

async function signs(identity: { publicKey: string; signPayload: (p: string) => Promise<string> }) {
    const raw = await identity.signPayload('room');
    const signature = Uint8Array.from(atob(raw.replaceAll('-', '+').replaceAll('_', '/')), (x) =>
        x.charCodeAt(0)
    );
    const key = await crypto.subtle.importKey(
        'jwk',
        JSON.parse(identity.publicKey),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify']
    );
    return crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        key,
        signature,
        new TextEncoder().encode('room')
    );
}

const globals = ['window', 'localStorage', 'indexedDB'] as const;
const originals = globals.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
afterEach(() => {
    globals.forEach((name, i) => {
        const original = originals[i];
        if (original) Object.defineProperty(globalThis, name, original);
        else delete (globalThis as Record<string, unknown>)[name];
    });
});

beforeEach(() => {
    mode = { open: 'ok', writes: 'ok' };
    databases = new Map();
    storage = new Map();
});

test('a new screen makes one identity and finds it again after a reload', async () => {
    const first = await (await freshModule(wallAt(0))).getOrCreateDeviceIdentity('wall');
    expect(await signs(first)).toBe(true);
    const page = await freshModule(wallAt(0));
    expect((await page.getOrCreateDeviceIdentity('wall')).publicKey).toBe(first.publicKey);
    expect(page.identityFailure('wall')).toBeUndefined();
});

test('a key store the browser cleared starts a new identity instead of an error', async () => {
    const first = await (await freshModule(wallAt(0))).getOrCreateDeviceIdentity('wall');
    databases.clear();
    const page = await freshModule(wallAt(0));
    const second = await page.getOrCreateDeviceIdentity('wall');
    expect(second.publicKey).not.toBe(first.publicKey);
    expect(await signs(second)).toBe(true);
    expect(page.identityFailure('wall')).toBeUndefined();
});

test('markers left by first loads at two positions name one identity', async () => {
    const first = await (await freshModule(wallAt(0))).getOrCreateDeviceIdentity('wall');
    // The second position's first load ran before the first wrote its marker.
    storage.set(
        'vizzy_device_identity_wall_c1r0_lab_default',
        JSON.stringify({ v: 2, slot: 'wall' })
    );
    const page = await freshModule(wallAt(2));
    expect((await page.getOrCreateDeviceIdentity('wall')).publicKey).toBe(first.publicKey);
    expect(page.identityFailure('wall')).toBeUndefined();
});

test('separate older identities at other positions still ask for the original address', async () => {
    for (const c of [0, 1])
        storage.set(
            `vizzy_device_identity_wall_c${c}r0_lab_default`,
            JSON.stringify({ v: 2, slot: `vizzy_device_identity_wall_c${c}r0_lab_default` })
        );
    const page = await freshModule(wallAt(2));
    expect(await refused(page)).toBe(true);
    expect(page.identityFailure('wall')).toBe('several');
});

test('blocked storage is reported as such and clears once a retry works', async () => {
    mode.open = 'error';
    const page = await freshModule(wallAt(0));
    let notified = 0;
    page.observeIdentity(() => notified++);
    expect(await refused(page)).toBe(true);
    expect(page.identityFailure('wall')).toBe('storage');
    // The bus asks again on its next connection.
    mode.open = 'ok';
    expect(await signs(await page.getOrCreateDeviceIdentity('wall'))).toBe(true);
    expect(page.identityFailure('wall')).toBeUndefined();
    expect(notified).toBe(2);
});

test('a browser that refuses to store keys is a storage problem', async () => {
    mode.writes = 'refused';
    const page = await freshModule(wallAt(0));
    expect(await refused(page)).toBe(true);
    expect(page.identityFailure('wall')).toBe('storage');
});

test('an insecure address is reported before storage is touched', async () => {
    const page = await freshModule('http://192.168.1.20:3000/wall?w=lab&c=0&r=0', false);
    expect(await refused(page)).toBe(true);
    expect(page.identityFailure('wall')).toBe('insecure');
    expect(databases.size).toBe(0);
});
