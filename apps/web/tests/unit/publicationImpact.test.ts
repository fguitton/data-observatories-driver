import { expect, test } from 'bun:test';

import { impactLines, programSummary, type Impact } from '../../src/lib/publicationImpact';

const impact = (change: Partial<Impact>): Impact => ({
    primary: false,
    walls: 0,
    wallNames: [],
    published: null,
    defaultId: undefined,
    defaultCommit: null,
    before: null,
    after: null,
    settingsBefore: undefined,
    settingsAfter: undefined,
    started: [],
    stopped: [],
    retained: [],
    paused: [],
    incompatible: [],
    tasksBefore: [],
    tasksAfter: [],
    ...change
});

test('the code change is said in words, without version ids or settings numbers (row 9)', () => {
    const sha = '83a45298ac0f4b1e9d27c6a5b0e1f2a3c4d5e6f7';
    const other = '1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e';
    const lines = (change: Partial<Impact>) => impactLines(impact(change)).join('\n');
    expect(lines({ after: sha, settingsAfter: 0 })).toContain('Adds code to this presentation.');
    expect(lines({ before: sha, settingsBefore: 2 })).toContain(
        'Removes this presentation’s code.'
    );
    expect(lines({ before: other, after: sha, settingsBefore: 1, settingsAfter: 1 })).toContain(
        'Changes the code.'
    );
    expect(lines({ before: sha, after: sha, settingsBefore: 1, settingsAfter: 2 })).toContain(
        'Changes the code’s settings.'
    );
    for (const change of [
        { after: sha, settingsAfter: 0 },
        { before: other, after: sha, settingsBefore: 1, settingsAfter: 3 }
    ]) {
        const text = lines(change);
        expect(text).not.toContain(sha.slice(0, 7));
        expect(text).not.toContain(other.slice(0, 7));
        expect(text).not.toMatch(/settings \d|no code|→/);
    }
});

test('code in a release is named in words, not by its path (row 9)', () => {
    expect(programSummary({ kind: 'element', name: 'Welcome', uses: [] })).toBe(
        'Welcome element · not on any slide yet'
    );
    expect(
        programSummary({ kind: 'element', name: 'Chart', uses: ['Intro'], dependencies: ['a'] })
    ).toBe('Chart element · on 1 slide · uses 1 other file');
    expect(programSummary({ kind: 'controller', name: 'Project', uses: [] })).toBe(
        'Project controller · runs for the whole presentation'
    );
});
