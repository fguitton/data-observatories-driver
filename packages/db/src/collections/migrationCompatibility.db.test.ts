import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { BSON, MongoClient, ObjectId, type Db } from 'mongodb';

import { createCollections } from './index';
import { planUpgrade, applyUpgrade } from './upgrade';

const uri = process.env.VIZZY_TEST_MONGO ?? process.env.LIBRARY_TEST_MONGO;
function rehearsal(name: string, run: (db: Db) => Promise<void>) {
    test.skipIf(!uri)(
        name,
        async () => {
            const client = await MongoClient.connect(uri!);
            const db = client.db('compat_' + new ObjectId());
            try {
                await run(db);
            } finally {
                await db.dropDatabase();
                await client.close();
            }
        },
        30000
    );
}
const apply = (db: Db) => applyUpgrade(db, undefined, 'invite-only');
const bytes = async (db: Db, name: string) =>
    BSON.serialize({ rows: await db.collection(name).find().sort({ _id: 1 }).toArray() });
rehearsal(
    'legacy audit history survives upgrade, interrupted index retirement and replay',
    async (db) => {
        const audits = db.collection('audits');
        const event = {
            createdAt: 1234,
            projectId: new ObjectId(),
            action: 'USER_ROLE_CHANGED',
            actorId: 'owner@example.test',
            changes: { role: 'editor' }
        };
        await audits.insertMany([
            { ...event, createdAt: new Date(1234) },
            { ...event, _version: 1 },
            { ...event, _version: 2 }
        ]);
        const name = 'audits_expireAt_ttl';
        await audits.createIndex({ expireAt: 1 }, { name, expireAfterSeconds: 1800 });
        const original = await bytes(db, 'audits');
        await assert.rejects(apply(db), /Unexpected audit expiry/);
        expect(await bytes(db, 'audits')).toEqual(original);
        await audits.dropIndex(name);
        await audits.createIndex({ expireAt: 1 }, { name, expireAfterSeconds: 0 });
        expect((await planUpgrade(db)).retireAuditExpiry).toBe(true);
        expect(await audits.indexExists(name)).toBe(true);
        expect((await apply(db)).retireAuditExpiry).toBe(false);
        expect(await audits.indexExists(name)).toBe(false);
        for (const doc of await audits.find().toArray())
            expect(doc).toMatchObject({ ...event, _version: 2 });
        const restored = await bytes(db, 'audits');
        await apply(db);
        expect(await bytes(db, 'audits')).toEqual(restored);
    }
);
