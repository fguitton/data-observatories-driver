import { expect, test } from 'bun:test';

import { MongoClient, ObjectId, type Collection } from 'mongodb';

import {
    AUDIT_FAILURES,
    auditFailureCounter,
    auditFailureSignal,
    clearAuditFailures,
    type AuditFailures
} from './auditFailures';

const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');

test.skipIf(!uri)(
    'lost audit entries from every gateway add up, keep the first time and clear only as seen (OPS-44)',
    async () => {
        const client = new MongoClient(uri!);
        const db = client.db('audit_failures_' + new ObjectId());
        try {
            // oxlint-disable-next-line repo/no-direct-db-collection -- A disposable database per test.
            const store = db.collection<AuditFailures>(AUDIT_FAILURES);
            expect(await auditFailureSignal(store)).toBeNull();

            // Two gateways share the record.
            const one = auditFailureCounter(() => store);
            const two = auditFailureCounter(() => store);
            await one.record(2000);
            await two.record(1000);
            await one.record(3000);
            expect(await auditFailureSignal(store)).toEqual({ count: 3, since: 1000 });
            expect(one.pending).toBe(0);

            // Clearing what someone saw, after another loss, changes nothing.
            expect(await clearAuditFailures(store, 2)).toBeNull();
            expect(await auditFailureSignal(store)).toEqual({ count: 3, since: 1000 });
            expect(await clearAuditFailures(store, 3)).toEqual({
                count: 3,
                since: 1000,
                last: 3000
            });
            expect(await auditFailureSignal(store)).toBeNull();

            // With the database unreachable the losses wait in the gateway, then arrive together.
            let reachable = false;
            const offline = auditFailureCounter(() => {
                if (!reachable) throw Error('Database unavailable');
                return store;
            });
            await offline.record(5000);
            await offline.record(4000);
            expect(offline.pending).toBe(2);
            expect(await auditFailureSignal(store)).toBeNull();
            reachable = true;
            await offline.flush();
            expect(offline.pending).toBe(0);
            expect(await auditFailureSignal(store)).toEqual({ count: 2, since: 4000 });
            expect(await store.findOne({})).toMatchObject({ last: 5000 });
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);

test('a lost entry is kept when the record cannot be written, and never throws', async () => {
    const calls: unknown[] = [];
    const store = {
        updateOne: async (...args: unknown[]) => {
            calls.push(args);
            throw Error('write refused');
        }
    } as unknown as Collection<AuditFailures>;
    const counter = auditFailureCounter(() => store);
    await counter.record(10);
    await counter.record(20);
    expect(counter.pending).toBe(2);
    expect(calls).toHaveLength(2);
    // The second attempt carries both losses.
    expect(calls[1]).toEqual([
        { _id: 'audit' },
        { $inc: { count: 2 }, $min: { since: 10 }, $max: { last: 20 } },
        { upsert: true }
    ]);
});
