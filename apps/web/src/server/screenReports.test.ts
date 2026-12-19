import { expect, test } from 'bun:test';

import { MongoClient, ObjectId } from 'mongodb';

import { reportScreen, screenRejoined, screenReports } from './screenReports';

const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');

test.skipIf(!uri)(
    'a screen stays reported until a page connects at its position again (OPS-28)',
    async () => {
        const client = new MongoClient(uri!);
        const db = client.db('screen_reports_' + new ObjectId());
        try {
            const grace = { email: 'grace@example.org', name: 'Grace Adeyemi' };
            await reportScreen(db, 'lab', { c: 3, r: 0 }, '  FM-20418 ', grace, 100);
            await reportScreen(db, 'lab', { c: 0, r: 1 }, '   ', grace, 110);
            await reportScreen(db, 'lobby', { c: 3, r: 0 }, null, grace, 120);
            // Reporting the same screen again replaces the report.
            const sam = { email: 'sam@example.org', name: null };
            await reportScreen(db, 'lab', { c: 3, r: 0 }, 'FM-20419', sam, 130);
            expect((await screenReports(db, 'lab')).sort((a, b) => a.at - b.at)).toEqual([
                { wallId: 'lab', c: 0, r: 1, reference: null, by: grace, at: 110 },
                { wallId: 'lab', c: 3, r: 0, reference: 'FM-20419', by: sam, at: 130 }
            ]);
            // Screen 4 of the lab connects again: its report ends, and only its own.
            await screenRejoined(db, 'lab', { c: 3, r: 0 });
            expect(
                (await screenReports(db)).map((r) => `${r.wallId}:${r.c}:${r.r}`).sort()
            ).toEqual(['lab:0:1', 'lobby:3:0']);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);
