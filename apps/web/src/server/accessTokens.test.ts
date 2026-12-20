import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';

import { MongoClient, ObjectId, type Collection } from 'mongodb';

import {
    issueAccessToken,
    listAccessTokens,
    markAccessTokenUsed,
    revokeAccessToken,
    revokeAllAccessTokens,
    verifyAccessToken,
    type StoredAccessToken
} from './accessTokens';

const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');
const run = test.skipIf(!uri);

let client: MongoClient;
let store: Collection<StoredAccessToken>;
beforeAll(async () => {
    if (!uri) return;
    client = new MongoClient(uri);
    // oxlint-disable-next-line repo/no-direct-db-collection -- Fixtures in the disposable database.
    store = client.db('access_tokens_' + new ObjectId()).collection('accessTokens');
});
afterAll(async () => {
    if (!uri) return;
    await store.db.dropDatabase();
    await client.close();
});

const DAY = 86_400_000;
const start = new Date('2026-12-17T10:00:00Z');
const later = (days: number) => new Date(start.getTime() + days * DAY);
const make = (owner = 'amira', days: 30 | 60 | 90 | 180 = 30) =>
    issueAccessToken(
        store,
        { owner, name: '  Amira’s   laptop ', project: null, scope: 'push', days },
        start
    );

// PLT-25: personal access tokens for Git over HTTPS.
describe('access tokens', () => {
    run('a new token is shown once and only its hash is stored', async () => {
        const { token, row } = await make();
        expect(token).toMatch(/^vzt_[a-f0-9]{24}_[a-f0-9]{64}$/);
        const stored = (await store.findOne({ _id: row.id }))!;
        expect(stored.hash).toBe(createHash('sha256').update(token).digest('hex'));
        expect(JSON.stringify(stored)).not.toContain(token.slice(-64));
        expect(stored.last4).toBe(token.slice(-4));
        expect(stored.name).toBe('Amira’s laptop');
        expect(stored.expires).toEqual(later(30));
        expect(row).not.toHaveProperty('hash');
        // Two tokens never share a secret.
        expect((await make()).token).not.toBe(token);
    });

    run('a name and an offered lifetime are required', async () => {
        const input = { owner: 'amira', name: ' ', project: null, scope: 'push' as const };
        await expect(issueAccessToken(store, { ...input, days: 30 })).rejects.toThrow(
            'Name the token'
        );
        await expect(
            issueAccessToken(store, { ...input, name: 'x'.repeat(81), days: 30 })
        ).rejects.toThrow('up to 80');
        await expect(
            issueAccessToken(store, { ...input, name: 'Laptop', days: 365 as never })
        ).rejects.toThrow('offered lifetimes');
    });

    run('the presented token is verified; anything else is unknown', async () => {
        const { token, row } = await make();
        const ok = await verifyAccessToken(store, token, later(1));
        expect(ok.ok && ok.token._id).toBe(row.id);
        // Same id, different secret: the hashes differ.
        const forged = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
        expect(await verifyAccessToken(store, forged, later(1))).toEqual({
            ok: false,
            reason: 'unknown'
        });
        for (const other of ['', 'password', 'vzt_' + row.id, token + 'a'])
            expect((await verifyAccessToken(store, other, later(1))).ok).toBe(false);
    });

    run('a token stops at its expiry and says so', async () => {
        const { token } = await make('lena', 60);
        expect((await verifyAccessToken(store, token, later(59.9))).ok).toBe(true);
        const at = await verifyAccessToken(store, token, later(60));
        expect(at.ok ? null : at.reason).toBe('expired');
        const rows = await listAccessTokens(store, 'lena', later(60));
        expect(rows.map((r) => r.expired)).toEqual([true]);
    });

    run('a use is recorded as the last-used time', async () => {
        const { token, row } = await make('tom');
        expect((await listAccessTokens(store, 'tom'))[0]!.lastUsed).toBeNull();
        await markAccessTokenUsed(store, row.id, later(2));
        expect((await listAccessTokens(store, 'tom', later(3)))[0]!.lastUsed).toBe(
            later(2).toISOString()
        );
        expect((await verifyAccessToken(store, token, later(3))).ok).toBe(true);
    });

    run('revoking stops a token at once, and only its owner’s token is revoked', async () => {
        const { token, row } = await make('kwame');
        expect(
            await revokeAccessToken(store, { id: row.id, owner: 'someone', by: 'x' }, later(1))
        ).toBeNull();
        expect((await verifyAccessToken(store, token, later(1))).ok).toBe(true);
        const revoked = await revokeAccessToken(
            store,
            { id: row.id, owner: 'kwame', by: 'kwame@example.test' },
            later(1)
        );
        expect(revoked?._id).toBe(row.id);
        const after = await verifyAccessToken(store, token, later(1));
        expect(after.ok ? null : after.reason).toBe('revoked');
        expect(await store.findOne({ _id: row.id })).toMatchObject({
            revoked: later(1),
            revokedBy: 'kwame@example.test'
        });
        expect(await listAccessTokens(store, 'kwame')).toEqual([]);
        // Revoking twice finds nothing to revoke.
        expect(await revokeAccessToken(store, { id: row.id, owner: 'kwame', by: 'x' })).toBeNull();
        // A revoked token is not used again.
        await markAccessTokenUsed(store, row.id, later(2));
        expect((await store.findOne({ _id: row.id }))!.lastUsed).toBeNull();
    });

    run('revoke all ends every token of that person, and no one else’s', async () => {
        const mine = [await make('ada'), await make('ada')];
        const theirs = await make('grace');
        expect(await revokeAllAccessTokens(store, { owner: 'ada', by: 'admin' }, later(1))).toBe(2);
        for (const { token } of mine)
            expect((await verifyAccessToken(store, token, later(1))).ok).toBe(false);
        expect((await verifyAccessToken(store, theirs.token, later(1))).ok).toBe(true);
        expect(await revokeAllAccessTokens(store, { owner: 'ada', by: 'admin' })).toBe(0);
    });
});
