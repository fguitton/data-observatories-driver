import { describe, expect, test } from 'bun:test';

import { publishStep } from './releaseChecks';

describe('publishStep', () => {
    test('a version with code opens the review, which builds and pins its code', () => {
        expect(publishStep({ code: true })).toBe('review');
    });
    test('a version without code publishes as it is, whatever its slides name', () => {
        expect(publishStep({ code: false })).toBe('publish');
    });
    test('an existing pin reviews its code', () => {
        expect(publishStep({ code: false, pinnedBuild: 'a1b2' })).toBe('review');
    });
});
