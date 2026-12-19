import { describe, expect, test } from 'bun:test';

import { loopNotices } from './signageNotices';

const lobby = { wallId: 'lobby', name: 'Lobby Portrait' };
const atrium = { wallId: 'atrium', name: 'Atrium' };

describe('overlap and empty-loop notices (GAL-65, AUT-97)', () => {
    test('another loop on one of its displays is an overlap Operations resolves', () => {
        expect(
            loopNotices(['slide'], [lobby, atrium], [{ wallId: 'lobby', loopName: 'Welcome' }])
        ).toEqual([
            {
                kind: 'overlap',
                title: 'Overlap',
                text: 'Lobby Portrait with Welcome. Operations chooses which plays.'
            }
        ]);
    });
    test('a loop with no slides darkens the displays it is set on', () => {
        expect(loopNotices([], [lobby, atrium], [])).toEqual([
            { kind: 'empty', title: 'Empty loop', text: 'Lobby Portrait and Atrium would go dark.' }
        ]);
    });
    test('a loop on no display, or with slides and to itself, has nothing to say', () => {
        expect(loopNotices([], [], [])).toEqual([]);
        expect(loopNotices(['slide'], [lobby], [])).toEqual([]);
    });
});
