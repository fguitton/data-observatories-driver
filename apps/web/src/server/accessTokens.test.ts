import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';

import { MongoClient, ObjectId, type Collection } from 'mongodb';

import {
    TOKEN_MAX_DAYS_DEFAULT,
    issueAccessToken,
    listAccessTokens,
    markAccessTokenUsed,
    renewAccessToken,
    revokeAccessToken,
    revokeAllAccessTokens,
    tokenMaxDays,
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
const make = (owner = 'amira', days = 30, max = TOKEN_MAX_DAYS_DEFAULT) =>
    issueAccessToken(
        store,
        { owner, name: '  Amira’s   laptop ', project: null, scope: 'push', days },
        max,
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

    run('a name is required, and the expiry is refused past the maximum', async () => {
        const input = { owner: 'amira', name: ' ', project: null, scope: 'push' as const };
        await expect(issueAccessToken(store, { ...input, days: 30 }, 90)).rejects.toThrow(
            'Name the token'
        );
        await expect(
            issueAccessToken(store, { ...input, name: 'x'.repeat(81), days: 30 }, 90)
        ).rejects.toThrow('up to 80');
        for (const days of [0, 91, 2.5, -1])
            await expect(
                issueAccessToken(store, { ...input, name: 'Laptop', days }, 90)
            ).rejects.toThrow('Choose from 1 to 90 days');
        // The maximum itself is allowed.
        expect((await make('max', 365, 365)).row.expires).toBe(later(365).toISOString());
    });

    run('the maximum is 90 days unless administrators set 1 to 365', () => {
        for (const unset of [null, undefined, 0, 366, 30.5, '120'])
            expect(tokenMaxDays(unset)).toBe(90);
        for (const set of [1, 30, 365]) expect(tokenMaxDays(set)).toBe(set);
    });

    run('renewing extends the same token, never past the maximum from today', async () => {
        const { token, row } = await make('nia', 30);
        // 10 days in, add 30: 60 days from creation, within 90 from today.
        const renewed = await renewAccessToken(
            store,
            { id: row.id, owner: 'nia', days: 30 },
            90,
            later(10)
        );
        expect(renewed.expires).toBe(later(60).toISOString());
        // Git keeps accepting the same secret past its first expiry.
        expect((await verifyAccessToken(store, token, later(45))).ok).toBe(true);
        // Adding 60 more would reach 120 days: capped at 90 days from today.
        const capped = await renewAccessToken(
            store,
            { id: row.id, owner: 'nia', days: 60 },
            90,
            later(10)
        );
        expect(capped.expires).toBe(later(100).toISOString());
        await expect(
            renewAccessToken(store, { id: row.id, owner: 'nia', days: 5 }, 90, later(10))
        ).rejects.toThrow('already lasts the longest');
        await expect(
            renewAccessToken(store, { id: row.id, owner: 'nia', days: 91 }, 90, later(10))
        ).rejects.toThrow('Choose from 1 to 90 days');
        // Only its owner renews it.
        await expect(
            renewAccessToken(store, { id: row.id, owner: 'someone', days: 5 }, 90, later(20))
        ).rejects.toThrow('Make a new one');
    });

    run('an expired or revoked token cannot be renewed', async () => {
        const expired = await make('omar', 30);
        await expect(
            renewAccessToken(store, { id: expired.row.id, owner: 'omar', days: 30 }, 90, later(30))
        ).rejects.toThrow('has expired. Make a new one');
        const revoked = await make('omar', 30);
        await revokeAccessToken(store, { id: revoked.row.id, owner: 'omar', by: 'omar' });
        await expect(
            renewAccessToken(store, { id: revoked.row.id, owner: 'omar', days: 30 }, 90, later(1))
        ).rejects.toThrow('is revoked. Make a new one');
        expect((await store.findOne({ _id: expired.row.id }))!.expires).toEqual(later(30));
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
