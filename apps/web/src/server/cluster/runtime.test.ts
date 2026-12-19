import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';

import { MongoClient, type Collection } from 'mongodb';

import { CLUSTER_MEMBERS, type Member, type WallMonitor } from './registry';
import { startCluster } from './runtime';

const uri = process.env.VIZZY_TEST_MONGO;

async function until(condition: () => boolean, what: string) {
    for (let i = 0; i < 300 && !condition(); i++) await Bun.sleep(10);
    if (!condition()) throw new Error('Timed out waiting until ' + what);
}

test.skipIf(!uri)(
    'a gateway whose heartbeat stalls past its expiry leaves the room unknown until it reports or leaves (AUT-45)',
    async () => {
        const client = await MongoClient.connect(uri!);
        const database = client.db('cluster_lapse_' + randomUUID().replaceAll('-', ''));
        const members = database.collection<Member>(CLUSTER_MEMBERS);
        const monitors = database.collection<WallMonitor>('vizzyWallMonitors');
        // Gateway B's heartbeats wait on this gate while it is stalled; its sockets stay open.
        let stalled: Promise<void> | undefined;
        let resume = () => {};
        const stalling = new Proxy(members, {
            get(target, key) {
                if (key === 'updateOne')
                    return async (...args: Parameters<Collection<Member>['updateOne']>) => {
                        await stalled;
                        return target.updateOne(...args);
                    };
                const value = Reflect.get(target, key);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });
        const secret = randomUUID();
        const gateway = (collection: Collection<Member>, galleries: string[]) =>
            startCluster({
                db: { members: collection, monitors },
                node: 'gateway',
                secret,
                host: '127.0.0.1',
                advertise: '127.0.0.1',
                port: 0,
                interval: 50,
                walls: () => new Map(),
                changed: () => {},
                bus: {
                    receive: () => {},
                    ready: () => {},
                    reconcile: async () => {},
                    presence: () => ({ editors: [], galleries })
                }
            });
        const a = await gateway(members, []);
        const b = await gateway(stalling, ['wall-1']);
        const presence = () => a.remotePresence();
        let left = false;
        const counts = (boot: string) => a.status().members.some((m) => m.boot === boot);
        try {
            await until(() => !!presence()?.[0]?.galleries.includes('wall-1'), 'B reports');
            // MongoDB's TTL monitor removes an expired row up to a minute later; without it the
            // row stays as it does in that minute.
            await members.dropIndex('expires_1');

            stalled = new Promise((release) => (resume = release));
            await until(() => !counts(b.boot), 'B expires');
            // B may still hold its Gallery: the room is unknown, never empty.
            expect(presence()).toBeNull();
            await Bun.sleep(200);
            expect(presence()).toBeNull();

            // B heartbeats again and reports its Gallery.
            resume();
            stalled = undefined;
            await until(() => !!presence()?.[0]?.galleries.includes('wall-1'), 'B reports again');

            // A clean stop removes B's row: the room is known, and empty.
            left = true;
            await b.stop();
            await until(() => !counts(b.boot), 'B leaves');
            expect(presence()).toEqual([]);
        } finally {
            resume();
            if (!left) await b.stop();
            await a.stop();
            await database.dropDatabase();
            await client.close();
        }
    },
    30_000
);
