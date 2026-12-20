import { expect, test } from 'bun:test';

import { MongoClient, ObjectId } from 'mongodb';

import { AuditsCollection } from './audits.collection';

const uri = process.env.VIZZY_TEST_MONGO;

// Decision 62 (PLT-67): audits keep their whole history. The index setup removes the 90-day
// expiry index an earlier setup created, and new entries carry no expiry.
test.skipIf(!uri)('audit entries never expire, and the old expiry index goes', async () => {
    const client = await MongoClient.connect(uri!);
    const db = client.db('audits_' + crypto.randomUUID().replaceAll('-', ''));
    try {
        await db
            .collection('audits')
            .createIndexes([
                { key: { expireAt: 1 }, name: 'audits_expireAt_ttl', expireAfterSeconds: 0 }
            ]);
        const audits = new AuditsCollection(db);
        const entry = await audits.insertLog({
            projectId: null,
            actorId: 'admin@example.test',
            action: 'USER_ROLE_CHANGED',
            outcome: 'success'
        });
        await audits.insert({
            projectId: null,
            actorId: 'admin@example.test',
            action: 'USER_SUSPENDED',
            outcome: 'success'
        } as Parameters<typeof audits.insert>[0]);
        const indexes = await db.collection('audits').indexes();
        expect(indexes.map((index) => index.name)).not.toContain('audits_expireAt_ttl');
        expect(indexes.filter((index) => index.expireAfterSeconds !== undefined)).toEqual([]);
        const stored = await db.collection('audits').findOne({ action: 'USER_ROLE_CHANGED' });
        expect(stored).not.toBeNull();
        expect(stored).not.toHaveProperty('expireAt');
        expect(
            await db.collection('audits').findOne({ action: 'USER_SUSPENDED' })
        ).not.toHaveProperty('expireAt');
        expect(entry.action).toBe('USER_ROLE_CHANGED');

        // A second setup on an already clean collection is quiet.
        await new AuditsCollection(db).findByProject('65a000000000000000000001');
        expect(
            (await db.collection('audits').indexes()).filter(
                (index) => index.expireAfterSeconds !== undefined
            )
        ).toEqual([]);
    } finally {
        await db.dropDatabase();
        await client.close();
    }
});

// OPS-44: the application reads audit entries without rewriting them, even an older schema.
test.skipIf(!uri)('reading a project’s audits leaves stored entries unchanged', async () => {
    const client = await MongoClient.connect(uri!);
    const db = client.db('audits_' + crypto.randomUUID().replaceAll('-', ''));
    try {
        const projectId = new ObjectId();
        const stored = {
            _id: new ObjectId(),
            projectId,
            action: 'STAGE_PUBLISHED',
            outcome: 'success',
            createdAt: 1000,
            _version: 1
        };
        await db.collection('audits').insertOne(stored);
        const [entry] = await new AuditsCollection(db).findByProject(projectId);
        expect(entry).toMatchObject({ action: 'STAGE_PUBLISHED', projectId: String(projectId) });
        expect(await db.collection('audits').findOne({ _id: stored._id })).toEqual(stored);
    } finally {
        await db.dropDatabase();
        await client.close();
    }
});
