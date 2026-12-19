import { expect, test } from 'bun:test';

import { recentActivity, type Version } from '../../src/lib/versions';

const version = (over: Partial<Version>): Version =>
    ({
        id: 'v',
        number: null,
        branchName: 'main',
        working: false,
        unsaved: false,
        createdAt: 1,
        authorEmail: 'amira.p@example.test',
        ...over
    }) as Version;

// Flow review 17: activity names people and never says a just-saved draft is unsaved.
test('recent activity names people and skips a working copy that matches its save', () => {
    const lines = recentActivity([
        version({ id: 'head', working: true, unsaved: false, updatedAt: 30, authorName: 'Amira' }),
        version({ id: 'v2', number: 2, createdAt: 30, authorName: 'Amira Patel' }),
        version({ id: 'v1', number: 1, createdAt: 10 })
    ]);
    expect(lines.map((l) => [l.who, l.what])).toEqual([
        ['Amira Patel', 'saved version 2'],
        ['Someone', 'saved version 1']
    ]);
});

test('a working copy with edits since its last save is listed', () => {
    const [line] = recentActivity([
        version({ id: 'head', working: true, unsaved: true, updatedAt: 40, authorName: 'Tom' }),
        version({ id: 'v1', number: 1, createdAt: 10 })
    ]);
    expect(line).toMatchObject({
        who: 'Tom',
        what: 'edited the slides (not saved as a version yet)'
    });
});
