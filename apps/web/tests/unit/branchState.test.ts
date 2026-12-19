import { expect, test } from 'bun:test';

import { branchState } from '../../src/lib/branchState';

test('the branch list claims nothing about ahead or behind that it cannot know (VER-18)', () => {
    expect(branchState({ dirty: false, commit: 'c1' })).toBe('All changes saved as versions');
    expect(branchState({ dirty: true, commit: 'c1' })).toBe('Unsaved changes · not a version yet');
    expect(branchState({ dirty: false, commit: '' })).toBe('No code yet');
    expect(branchState({ dirty: false, commit: 'c1' })).not.toMatch(/up to date|ahead|behind/i);
});
