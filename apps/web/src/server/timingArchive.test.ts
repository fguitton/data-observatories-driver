import { expect, test } from 'bun:test';

import { createCollections } from '@repo/db/collections';
import { MongoClient } from 'mongodb';

import { timingExport } from '~/lib/timingExport';
import { readTiming, timingPacket, type TimingSample } from '~/lib/timingProbe';
import { observedGrid, wallGeometry } from '~/lib/wallGeometry';

import { TimingArchive } from './timingArchive';

test('timing and Operations use configured geometry, then observed positions', () => {
    const observedLayout = observedGrid([
        { col: 0, row: 2 },
        { col: 1, row: 0 }
    ]);
    expect(wallGeometry({ observedLayout })).toEqual({
        columns: 2,
        rows: 3,
        screenWidth: 1920,
        screenHeight: 1080
    });
    const layoutTemplate = {
        columns: 1,
        rows: 5,
        screenWidth: 1080,
        screenHeight: 1920,
        configuredBy: 'private'
    };
    expect(wallGeometry({ layoutTemplate, observedLayout })).toEqual({
        columns: 1,
        rows: 5,
        screenWidth: 1080,
        screenHeight: 1920
    });
    expect(wallGeometry({})).toBeNull();
});

const uri = process.env.VIZZY_TEST_MONGO;
test.skipIf(!uri)(
    'two gateways retain the whole session without a polling browser, isolate recordings and expire them',
    async () => {
        const client = new MongoClient(uri!);
        const db = client.db('vizzy_timing_test_' + crypto.randomUUID().replaceAll('-', ''));
        try {
            const { walls } = createCollections(db);
            const { id } = await walls.insert({
                wallId: 'test',
                launchId: 'show',
                name: 'Test wall',
                lastSeen: Date.now()
            });
            let now = Date.now();
            const gateways = [new TimingArchive(db, () => now), new TimingArchive(db, () => now)];
            const layout = { columns: 8, rows: 8, screenWidth: 1280, screenHeight: 720 };
            const run = await gateways[0].start('test', layout, [], false);
            const grant = { launch: 'show', until: run.until, recordingId: run._id };
            const started = await Promise.all(
                [0, 1].map(() => walls.changeTimingProbe(id, 'show', null, grant))
            );
            expect(started.filter(Boolean)).toHaveLength(1);
            expect(await walls.changeTimingProbe(id, 'show', run.until - 1, null)).toBe(false);
            const peers = Array.from({ length: 64 }, () => ({}));
            for (let tick = 0; tick < 150; tick++) {
                now = run.started + tick * 2000 + 500;
                for (const [i, peer] of peers.entries()) {
                    const packet = timingPacket(run.until, {
                        frames: 119,
                        p95: 16.7,
                        max: 22,
                        peak: 23,
                        records: tick
                    } as TimingSample);
                    gateways[i % 2].capture(
                        run._id,
                        peer,
                        i % 8,
                        Math.floor(i / 8),
                        readTiming(new DataView(packet), run.until, now)!
                    );
                }
                await Promise.all(gateways.map((g) => g.flush(run._id)));
            }
            expect((await gateways[0].list('test'))[0].ready).toBe(false);
            now = run.until + 4000;
            const reader = new TimingArchive(db, () => now);
            expect((await reader.list('test'))[0].ready).toBe(true);
            const report = await timingExport((after) => reader.page('test', run._id, after));
            expect(report.layout).toEqual(layout);
            expect(report.sampleCount).toBe(9600);
            expect(report.reportingPositions).toBe(64);
            expect(report.screens.every((s) => s.count === 150 && s.maxGapMs === 2000)).toBe(true);
            expect(new Set(report.samples.map((r) => r.at(-1))).size).toBe(2);
            expect(report.samples.every((r) => r.length === report.fields.length)).toBe(true);
            expect(report.samples.at(-1)![report.fields.indexOf('records')]).toBe(149);
            expect(JSON.stringify(report)).not.toContain(run._id);
            expect(reader.page('other', run._id)).rejects.toThrow('unavailable');
            const partial = await reader.start(
                'test',
                { ...layout, columns: 3, rows: 1 },
                [],
                false
            );
            const sample = readTiming(
                new DataView(timingPacket(partial.until, { frames: 120 } as TimingSample)),
                partial.until,
                now
            )!;
            reader.capture(partial._id, {}, 2, 0, sample);
            await reader.stop(partial._id, now + 200);
            reader.capture(partial._id, {}, 0, 0, { ...sample, received: now + 500 });
            await reader.flush(partial._id);
            now += 5000;
            const early = await timingExport((after) => reader.page('test', partial._id, after));
            expect(early.expectedPositions).toBe(3);
            expect(early.reportingPositions).toBe(1);
            expect(early.ended - early.started).toBe(200);
            now = partial.expires.getTime() + 1;
            expect(await reader.list('test')).toEqual([]);
            expect(reader.page('test', run._id)).rejects.toThrow('expired');
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    },
    30000
);
