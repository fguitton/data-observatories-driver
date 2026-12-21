import { expect, test } from 'bun:test';

import {
    consequences,
    impactLines,
    programSummary,
    publishChecks,
    type Impact
} from '../../src/lib/publicationImpact';

const impact = (change: Partial<Impact>): Impact => ({
    primary: false,
    walls: 0,
    wallNames: [],
    signage: [],
    sharedFormats: [],
    ending: [],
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

test('the Preview step lists the checks a version passed and what it warns about (row 7)', () => {
    expect(publishChecks({ slides: 1, programs: null })).toEqual([
        { ok: true, text: '1 slide' },
        { ok: true, text: 'No code to build' }
    ]);
    expect(publishChecks({ slides: 10, programs: 3, incompatible: ['scores'] })).toEqual([
        { ok: true, text: '10 slides' },
        { ok: true, text: 'The code builds: 3 programs' },
        { ok: true, text: 'Every slide has the code it uses' },
        {
            ok: false,
            text: 'scores starts with empty saved state: the new code can’t read the old one.'
        }
    ]);
});

test('the Preview step says what changes for Gallery visitors, displays and services (row 7)', () => {
    expect(consequences({ version: 'Version 4', current: null, impact: null })).toEqual([
        'Gallery visitors get Version 4. It isn’t in the Gallery yet.',
        'Displays showing it now keep what they show until it ends.',
        'No services or scheduled tasks change.'
    ]);
    const services = impactLines(impact({ primary: true, started: ['scores'] }));
    expect(
        consequences({ version: 'Version 6', current: 'Version 5 (release 2)', impact: services })
    ).toEqual([
        'Gallery visitors get Version 6 instead of Version 5 (release 2).',
        'Displays showing it now keep what they show until it ends.',
        'This presentation’s release decides which services run for every display.',
        'Services that start: scores'
    ]);
});

// Decision 121: unpublishing ends the Gallery's presentations of the format; others keep going.
test('unpublishing names the displays whose Gallery presentation ends', () => {
    const lines = impactLines(impact({ ending: ['Lobby'], walls: 1, wallNames: ['Atrium'] }));
    expect(lines).toContain('Displays where the Gallery’s presentation of it ends: Lobby');
    expect(lines).toContain('Displays that keep what they show: Atrium');
    expect(impactLines(impact({})).join('\n')).not.toContain('presentation of it ends');
});

test('reports signage reloads separately from other formats that share services', () => {
    const lines = impactLines(
        impact({ primary: true, signage: ['Café'], sharedFormats: ['South wall'] })
    );
    expect(lines.some((l) => l.includes('Café') && l.includes('next loads'))).toBe(true);
    expect(lines.some((l) => l.includes('South wall') && l.includes('services'))).toBe(true);
});
