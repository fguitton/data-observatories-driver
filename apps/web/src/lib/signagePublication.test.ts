import { describe, expect, test } from 'bun:test';

import type { SignageSlideEntry } from '@repo/db/documents';
import { DEFAULT_STAGE_LAYOUT } from '@repo/db/schema';

import { publication } from './signagePublication';
import { SCHEDULE_TIME_ZONE } from './signageSchedule';

const one = { id: 'a', projectId: 'p', slideId: 'one' };
const two = { id: 'b', projectId: 'p', slideId: 'two' };
const content = (
    entries: SignageSlideEntry[],
    defaultGapDurationMs = 0,
    gapMode: 'hold' | 'blank' = 'hold'
) => ({
    layout: DEFAULT_STAGE_LAYOUT,
    entries,
    defaultDisplayDurationMs: 10_000,
    defaultGapDurationMs,
    gapMode,
    schedule: [] as Array<typeof weekdays>,
    /** As what plays, its version. */
    liveRevision: 1
});
/** Monday to Friday, 07:00–19:00 on the Lobby. */
const weekdays = {
    id: 'w',
    wallIds: ['lobby'],
    days: [0, 1, 2, 3, 4],
    fromMinute: 420,
    toMinute: 1140,
    firstDate: null as string | null,
    lastDate: null as string | null,
    timeZone: SCHEDULE_TIME_ZONE
};

describe('where a loop’s draft stands (GAL-63)', () => {
    test('an empty draft is a draft, never published', () => {
        expect(publication({ live: content([]), draft: content([]), review: null })).toBe('draft');
        expect(publication({ live: content([one]), draft: content([]), review: null })).toBe(
            'draft'
        );
    });
    test('a draft that differs from what plays waits for Publish loop', () => {
        const live = content([one, two]);
        for (const draft of [
            content([one]),
            content([two, one]),
            content([{ ...one, displayDurationMs: 20_000 }, two]),
            content([{ ...one, gapDurationMs: 2_000 }, two]),
            content([one, two], 2_000),
            { ...content([one, two]), gapMode: 'blank' as const },
            { ...content([one, two]), defaultDisplayDurationMs: 30_000 },
            { ...content([one, two]), layout: { ...DEFAULT_STAGE_LAYOUT, rows: 2 } },
            // Where and when it plays is part of the draft too (GAL-64).
            { ...content([one, two]), schedule: [weekdays] }
        ])
            expect(publication({ live, draft, review: null })).toBe('draft');
    });
    test('the draft Operations has waits for them; a later edit is a draft again', () => {
        const review = { content: content([one, two]), liveRevision: 1 };
        expect(publication({ live: content([one]), draft: content([one, two]), review })).toBe(
            'waiting'
        );
        expect(publication({ live: content([one]), draft: content([one]), review })).toBe('draft');
    });
    test('a request made before what plays changed is out of date, to ask again', () => {
        const review = { content: content([one, two]), liveRevision: 1 };
        const live = { ...content([one]), liveRevision: 2 };
        expect(publication({ live, draft: content([one, two]), review })).toBe('outOfDate');
        expect(publication({ live, draft: content([one]), review })).toBe('draft');
    });
    test('a draft the displays already play is published', () => {
        expect(
            publication({
                live: content([one, two], 1_000),
                draft: content([one, two], 1_000),
                review: null
            })
        ).toBe('published');
    });
});
