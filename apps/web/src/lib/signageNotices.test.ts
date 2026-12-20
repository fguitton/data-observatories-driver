import { describe, expect, test } from 'bun:test';

import type { SignageScheduleEntry } from '@repo/db/schema';

import { loopNotices } from './signageNotices';
import { SCHEDULE_TIME_ZONE } from './signageSchedule';

const lobby = { wallId: 'lobby', name: 'Lobby Portrait' };
const atrium = { wallId: 'atrium', name: 'Atrium' };
const time = (
    wallIds: string[],
    days: number[],
    fromMinute: number,
    toMinute: number
): SignageScheduleEntry => ({
    id: crypto.randomUUID(),
    wallIds,
    days,
    fromMinute,
    toMinute,
    firstDate: null,
    lastDate: null,
    timeZone: SCHEDULE_TIME_ZONE,
    addedAt: 1
});
const welcome = {
    id: 'welcome',
    name: 'Welcome',
    enabled: true,
    schedule: [time(['lobby'], [0, 1, 2, 3, 4], 7 * 60, 19 * 60)]
};
const monday = Date.parse('2027-01-18T00:00:00Z');

describe('overlap and empty-loop notices (GAL-65, AUT-97)', () => {
    test('a time that meets another loop’s on a display is an overlap Operations resolves', () => {
        const evening = {
            id: 'evening',
            entries: ['slide'],
            schedule: [time(['lobby', 'atrium'], [3], 17 * 60, 21 * 60 + 30)]
        };
        expect(loopNotices(evening, [lobby, atrium], [welcome], monday)).toEqual([
            {
                kind: 'overlap',
                title: 'Overlap',
                text: 'Lobby Portrait, Thursday, 17:00–19:00, with Welcome. Operations chooses which plays.'
            }
        ]);
    });
    test('a loop with no slides darkens the displays it is scheduled on', () => {
        const empty = {
            id: 'empty',
            entries: [],
            schedule: [time(['lobby', 'atrium'], [5], 0, 60)]
        };
        expect(loopNotices(empty, [lobby, atrium], [welcome], monday)).toEqual([
            { kind: 'empty', title: 'Empty loop', text: 'Lobby Portrait and Atrium would go dark.' }
        ]);
    });
    test('a loop with no times, or with slides and to itself, has nothing to say', () => {
        expect(
            loopNotices({ id: 'x', entries: [], schedule: [] }, [lobby, atrium], [welcome], monday)
        ).toEqual([]);
        expect(
            loopNotices(
                { id: 'x', entries: ['slide'], schedule: [time(['lobby'], [5, 6], 0, 1440)] },
                [lobby],
                [welcome],
                monday
            )
        ).toEqual([]);
    });
});
