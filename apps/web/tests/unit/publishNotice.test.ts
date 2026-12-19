import { expect, test } from 'bun:test';

import { publishedNotice } from '../../src/lib/publishNotice';

test('after publishing, Undo puts back the earlier release, or withdraws a first one (row 26)', () => {
    const again = publishedNotice({ projectId: 'p', stageId: 'wide', now: 'v3', before: 'v1' });
    expect(again.title).toBe('Published to the Gallery');
    expect(again.undo).toEqual({
        projectId: 'p',
        stageId: 'wide',
        commitId: 'v1',
        expectedPublished: 'v3'
    });
    const first = publishedNotice({ projectId: 'p', stageId: 'wide', now: 'v3', before: null });
    expect(first.undo.commitId).toBeNull();
    expect(first.description).toBe('Visitors can choose it in the Gallery now.');
});
