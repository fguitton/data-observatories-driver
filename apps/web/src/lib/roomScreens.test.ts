import { expect, test } from 'bun:test';

import { roomScreens } from './roomScreens';

test('count positions once, exclude out-of-layout tiles and keep unknown distinct from offline', () => {
    const online = [
        { c: 0, r: 0 },
        { c: 0, r: 0 },
        { c: 1, r: 1 },
        { c: 3, r: 0 }
    ];
    expect(roomScreens(2, 2, { online, complete: true })).toEqual({
        online: 2,
        total: 4,
        offline: [
            { c: 1, r: 0 },
            { c: 0, r: 1 }
        ],
        complete: true
    });
    expect(roomScreens(2, 2, { online, complete: false })).toEqual({
        online: 2,
        total: 4,
        offline: [],
        complete: false
    });
});
