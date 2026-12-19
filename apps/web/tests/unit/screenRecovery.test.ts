import { expect, test } from 'bun:test';

import {
    identifyText,
    RECOVERY_MS,
    recoveryOf,
    reloadConsequence,
    screenNumber,
    screensNamed
} from '../../src/components/operations/screens';

const reload = {
    targets: [
        { c: 0, r: 0 },
        { c: 1, r: 0 }
    ],
    at: 1000,
    started: 5000
};

test('a screen rejoins only when a page connects at its position after the reload', () => {
    // The page that was there before the reload is still listed: it has not rejoined yet.
    const before = [
        { col: 0, row: 0, since: 400 },
        { col: 1, row: 0, since: 900 }
    ];
    expect(recoveryOf(reload, before, 6000)).toEqual({
        rejoined: [],
        waiting: reload.targets,
        done: false
    });
    // Screen 1 came back; screen 2's old page is gone and nothing replaced it.
    const after = [{ col: 0, row: 0, since: 3000 }];
    expect(recoveryOf(reload, after, 6000)).toEqual({
        rejoined: [{ c: 0, r: 0 }],
        waiting: [{ c: 1, r: 0 }],
        done: false
    });
    // Time is up: the check ends with screen 2 still missing.
    expect(recoveryOf(reload, after, 5000 + RECOVERY_MS).done).toBe(true);
    // Both back: done before the time is up.
    const both = [...after, { col: 1, row: 0, since: 3200 }];
    expect(recoveryOf(reload, both, 6000)).toMatchObject({ waiting: [], done: true });
});

test('screens are numbered row by row and named in plain words', () => {
    expect(screenNumber({ c: 0, r: 0 }, 4)).toBe(1);
    expect(screenNumber({ c: 3, r: 1 }, 4)).toBe(8);
    expect(screensNamed([4])).toBe('Screen 4');
    expect(screensNamed([7, 4])).toBe('Screens 4 and 7');
    expect(screensNamed([5, 1, 2])).toBe('Screens 1, 2 and 5');
});

test('a reload says what the room sees before it runs', () => {
    expect(reloadConsequence(4, 8)).toBe(
        'Screen 4 goes dark for a few seconds while its page reloads, then rejoins what the display shows. The other 7 connected screens keep showing.'
    );
    expect(reloadConsequence(1, 1)).toBe(
        'Screen 1 goes dark for a few seconds while its page reloads, then rejoins what the display shows.'
    );
    expect(reloadConsequence(null, 8)).toBe(
        'All 8 connected screens reload at once. The room sees them go dark for a few seconds, then they rejoin what the display shows.'
    );
});

test('Identify names the screens that did not reply (OPS-19)', () => {
    expect(identifyText('Lab', null, [], 8)).toBe('Lab’s screens show their numbers for 30 s.');
    expect(identifyText('Lab', null, [7, 4], 8)).toBe(
        'Lab’s screens show their numbers for 30 s. Screens 4 and 7 did not reply.'
    );
    expect(identifyText('Lab', null, [1, 2], 2)).toBe(
        'No screen of Lab replied. They are not connected, or their pages could not show their numbers.'
    );
    expect(identifyText('Lab', 3, [], 8)).toBe('Screen 3 shows its number for 30 s.');
    expect(identifyText('Lab', 3, [3], 8)).toBe(
        'Screen 3 did not reply. It is not connected, or its page could not show its number.'
    );
});
