import { test, expect } from 'bun:test';
import assert from 'node:assert/strict';

import { MongoClient, ObjectId } from 'mongodb';
import sharp from 'sharp';

import { compose } from './compose';
import { captureData, permitted } from './data';
import { queue, type Job } from './queue';

test('only opted-in public state survives the live session', () => {
    const base = { updated: new Date(1234), sequence: 10 };
    expect(permitted({ ...base, state: '{"public":{"n":1}}' })).toBeUndefined();
    expect(
        permitted({ ...base, state: '{"secret":"private","public":{"n":1},"preview":true}' })
    ).toEqual({ source: 'snapshot', value: { n: 1 }, sequence: 10, updated: 1234 });
});

test('64 native viewports, bounded processing, portrait aspect ratio and tile failure', async () => {
    let busy = 0,
        peak = 0;
    const coords = new Set<string>();
    const pixel = await sharp({ create: { width: 1, height: 1, background: '#234', channels: 3 } })
        .png()
        .toBuffer();
    const wall = { columns: 16, rows: 4, screenWidth: 1920, screenHeight: 1080 };
    const output = await compose(wall, async (col, row) => {
        coords.add(col + ',' + row);
        peak = Math.max(peak, ++busy);
        await Promise.resolve();
        busy--;
        return pixel;
    });
    expect(peak).toBe(2);
    expect(coords.size).toBe(64);
    expect([output.width, output.height]).toEqual([4096, 576]);
    const portrait = await compose(
        { columns: 1, rows: 1, screenWidth: 540, screenHeight: 960 },
        async () => pixel
    );
    expect((await sharp(portrait.thumbnail).metadata()).width).toBe(270);
    await assert.rejects(
        compose(wall, async () => {
            throw Error('lost tile');
        }),
        /lost tile/
    );
});
test.skipIf(!process.env.LIBRARY_TEST_MONGO)(
    'fenced preview takeover, immutable manifest and retry',
    async () => {
        const client = new MongoClient(process.env.LIBRARY_TEST_MONGO!);
        const db = client.db('preview_' + new ObjectId());
        try {
            // oxlint-disable-next-line repo/no-direct-db-collection -- disposable lease and fencing fixture
            const jobs = db.collection<Job>('captures');
            const a = queue(jobs),
                b = queue(jobs);
            const target = {
                project: 'p',
                stage: 'wide',
                commit: 'v1',
                slide: 's',
                version: 'one',
                layout: { columns: 1, rows: 1, screenWidth: 120, screenHeight: 80 }
            };
            const picture = {
                image: 'ok',
                thumbnail: 'tiny',
                width: 120,
                height: 80,
                duration: 1,
                fingerprint: 'hash'
            };
            await Promise.all([a.schedule(target, 5), b.schedule(target, 10)]);
            await a.schedule({ ...target, commit: 'v2', version: 'two' }, 7);
            expect(await jobs.countDocuments()).toBe(2);
            const old = (await a.claim())!;
            expect(old.priority).toBe(10);
            expect(await b.renew(old)).toBe(true);
            await jobs.updateOne({ _id: old._id }, { $set: { due: new Date(0) } });
            const fresh = (await b.claim())!;
            expect(fresh._id).toBe(old._id);
            expect(await a.finish(old, picture)).toBe(false);
            expect(await b.finish(fresh, picture)).toBe(true);
            await a.schedule(target, 100);
            expect(await b.retry(old._id)).toBe(false);
            expect(await b.refreshPublished('p', ['v1'])).toBe(0);
            const other = (await a.claim())!;
            expect(other.commit).toBe('v2');
            await jobs.updateOne({ _id: other._id }, { $set: { attempts: 3 } });
            await a.fail({ ...other, attempts: 3 }, 'failed');
            expect(await a.claim()).toBeNull();
            expect(await a.retry(other._id)).toBe(true);
            expect((await b.claim())?.attempts).toBe(1);
            expect((await jobs.findOne({ _id: old._id }))?.picture).toEqual(picture);
            await a.schedule({ ...target, published: true }, 100);
            const released = (await a.claim())!;
            expect(await a.finish(released, picture)).toBe(true);
            expect(await b.refreshPublished('p', ['v1'])).toBe(1);
            expect((await jobs.findOne({ _id: released._id }))?.picture).toEqual(picture);
            expect((await jobs.findOne({ _id: old._id }))?.status).toBe('ready');
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);

test('sample data and isolated simulation never dispatch a task or pass production store records', async () => {
    const { mock } = await import('bun:test');
    const runs = { findOne: async () => null };
    const repo = { id: 'project', read: async () => Buffer.from('{"votes":13}') };
    const programs = [
        { kind: 'backend', code: 'dashboard' },
        { kind: 'service', name: 'feed', code: 'sample-provider' },
        { kind: 'task', code: 'forbidden' }
    ];
    const scene = { now: 12000, elapsed: 2000, slide: 'one', commit: 'abc' };
    const invoke = mock(async (_project: unknown, code: string, ...args: unknown[]) => {
        if (code === 'sample-provider') return { public: { count: 3 } };
        assert.equal(code, 'dashboard');
        assert.deepEqual(args.at(-1), []);
        const event = args[2] as {
            commands: unknown[];
            feeds: object;
            services: object;
            transitions: { effectiveAt: number }[];
        };
        assert.deepEqual(event.commands, []);
        assert.deepEqual(event.feeds, {});
        assert.deepEqual({ ...event.services }, { feed: { count: 3 } });
        assert.equal(event.transitions[0].effectiveAt, 10000);
        return { result: { public: { votes: 3 }, secret: 1 }, changes: [{ name: 'do-not-save' }] };
    });
    type Args = Parameters<typeof captureData>;
    const get = (assets: Record<string, string>) =>
        captureData(
            runs as unknown as Args[0],
            repo as unknown as Args[1],
            { programs, assets } as unknown as Args[2],
            'bundle',
            scene,
            invoke
        );
    expect((await get({ 'assets/preview.json': 'hash' }))?.value).toEqual({ votes: 13 });
    expect(invoke).not.toHaveBeenCalled();
    expect(await get({})).toEqual({
        source: 'simulation',
        sequence: 1,
        updated: 0,
        value: { votes: 3 }
    });
    expect(invoke).toHaveBeenCalledTimes(2);
});
