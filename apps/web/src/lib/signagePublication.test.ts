import { describe, expect, test } from 'bun:test';

import type { SignageSlideEntry } from '@repo/db/documents';
import { DEFAULT_STAGE_LAYOUT } from '@repo/db/schema';

import { publication } from './signagePublication';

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
    gapMode
});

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
            { ...content([one, two]), layout: { ...DEFAULT_STAGE_LAYOUT, rows: 2 } }
        ])
            expect(publication({ live, draft, review: null })).toBe('draft');
    });
    test('the draft Operations has waits for them; a later edit is a draft again', () => {
        const review = { content: content([one, two]) };
        expect(publication({ live: content([one]), draft: content([one, two]), review })).toBe(
            'waiting'
        );
        expect(publication({ live: content([one]), draft: content([one]), review })).toBe('draft');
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
