import { describe, expect, test } from 'bun:test';

import { publication } from './signagePublication';

const one = { id: 'a', projectId: 'p', slideId: 'one' };
const two = { id: 'b', projectId: 'p', slideId: 'two' };

describe('where a loop’s draft stands (GAL-63)', () => {
    test('an empty draft is a draft, never published', () => {
        expect(publication({ entries: [], draft: [], review: null })).toBe('draft');
        expect(publication({ entries: [one], draft: [], review: null })).toBe('draft');
    });
    test('a draft that differs from what plays waits for Publish loop', () => {
        expect(publication({ entries: [one], draft: [one, two], review: null })).toBe('draft');
        expect(publication({ entries: [one, two], draft: [two, one], review: null })).toBe('draft');
        expect(
            publication({
                entries: [one],
                draft: [{ ...one, displayDurationMs: 20_000 }],
                review: null
            })
        ).toBe('draft');
    });
    test('the draft Operations has waits for them; a later edit is a draft again', () => {
        const review = { entries: [one, two] };
        expect(publication({ entries: [one], draft: [one, two], review })).toBe('waiting');
        expect(publication({ entries: [one], draft: [one], review })).toBe('draft');
    });
    test('a draft the displays already play is published', () => {
        expect(publication({ entries: [one, two], draft: [one, two], review: null })).toBe(
            'published'
        );
    });
});
