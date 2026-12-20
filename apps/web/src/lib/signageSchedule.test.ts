import { describe, expect, test } from 'bun:test';

import type { SignageScheduleEntry } from '@repo/db/schema';

import {
    describeEntry,
    describeOverlap,
    nextChange,
    playingAt,
    SCHEDULE_TIME_ZONE,
    scheduleOverlaps,
    stampSchedule,
    zonedInstant,
    type ScheduledLoop
} from './signageSchedule';

// GAL-64 and GAL-65: what plays on a display when, every week, and where two loops' times meet.

const at = (iso: string) => Date.parse(iso);
const time = (text: string) => {
    const [hours, minutes] = text.split(':').map(Number);
    return hours * 60 + minutes;
};
const entry = (
    id: string,
    days: number[],
    from: string,
    to: string,
    more: Partial<SignageScheduleEntry> = {}
): SignageScheduleEntry => ({
    id,
    wallIds: ['lobby'],
    days,
    fromMinute: time(from),
    toMinute: time(to),
    firstDate: null,
    lastDate: null,
    timeZone: SCHEDULE_TIME_ZONE,
    addedAt: 1,
    ...more
});
const loop = (
    id: string,
    schedule: readonly SignageScheduleEntry[],
    enabled = true
): ScheduledLoop => ({ id, name: id, enabled, schedule });
const weekdays = [0, 1, 2, 3, 4];
const playing = (loops: ScheduledLoop[], iso: string, wallId = 'lobby') =>
    playingAt(loops, wallId, at(iso))?.loopId ?? null;

describe('what plays when', () => {
    const welcome = loop('welcome', [entry('w', weekdays, '07:00', '19:00')]);

    test('a loop plays from the start of its time until just before its end', () => {
        // Monday 18 January 2027: London is on UTC in winter.
        expect(playing([welcome], '2027-01-18T06:59:59.999Z')).toBeNull();
        expect(playing([welcome], '2027-01-18T07:00:00.000Z')).toBe('welcome');
        expect(playing([welcome], '2027-01-18T18:59:59.999Z')).toBe('welcome');
        expect(playing([welcome], '2027-01-18T19:00:00.000Z')).toBeNull();
    });

    test('it repeats every week on its days, and nothing plays on the others', () => {
        for (const day of ['18', '19', '20', '21', '22'])
            expect(playing([welcome], `2027-01-${day}T12:00:00Z`)).toBe('welcome');
        expect(playing([welcome], '2027-01-23T12:00:00Z')).toBeNull();
        expect(playing([welcome], '2027-01-24T12:00:00Z')).toBeNull();
        // Weeks and months later, on the same days.
        expect(playing([welcome], '2027-02-15T12:00:00Z')).toBe('welcome');
        expect(playing([welcome], '2027-06-19T11:00:00Z')).toBeNull();
    });

    test('it plays only on its own displays', () => {
        expect(playing([welcome], '2027-01-18T12:00:00Z', 'atrium')).toBeNull();
    });

    test('a time that runs past midnight belongs to the day it starts', () => {
        const night = loop('night', [entry('n', [4], '19:00', '07:00')]); // Fridays.
        expect(playing([night], '2027-01-22T18:59:00Z')).toBeNull();
        expect(playing([night], '2027-01-22T19:00:00Z')).toBe('night');
        expect(playing([night], '2027-01-23T06:59:00Z')).toBe('night');
        expect(playing([night], '2027-01-23T07:00:00Z')).toBeNull();
        // Thursday night is not Friday's.
        expect(playing([night], '2027-01-22T02:00:00Z')).toBeNull();
    });

    test('all day runs from midnight to midnight', () => {
        const allDay = loop('all', [entry('a', [6], '00:00', '24:00')]); // Sundays.
        expect(playing([allDay], '2027-01-23T23:59:59Z')).toBeNull();
        expect(playing([allDay], '2027-01-24T00:00:00Z')).toBe('all');
        expect(playing([allDay], '2027-01-24T23:59:59Z')).toBe('all');
        expect(playing([allDay], '2027-01-25T00:00:00Z')).toBeNull();
    });

    test('first and last dates bound the weeks it repeats in', () => {
        const winter = loop('winter', [
            entry('c', [0, 1, 2, 3, 4, 5, 6], '00:00', '24:00', {
                firstDate: '2026-12-24',
                lastDate: '2027-01-02'
            })
        ]);
        expect(playing([winter], '2026-12-23T23:59:59Z')).toBeNull();
        expect(playing([winter], '2026-12-24T00:00:00Z')).toBe('winter');
        expect(playing([winter], '2027-01-02T23:59:59Z')).toBe('winter');
        expect(playing([winter], '2027-01-03T00:00:00Z')).toBeNull();
    });

    test('times are local: 07:00 stays 07:00 across a daylight saving change', () => {
        // Summer time starts on Sunday 28 March 2027: London is an hour ahead of UTC.
        expect(playing([welcome], '2027-03-26T06:59:00Z')).toBeNull();
        expect(playing([welcome], '2027-03-26T07:00:00Z')).toBe('welcome');
        expect(playing([welcome], '2027-03-29T05:59:00Z')).toBeNull();
        expect(playing([welcome], '2027-03-29T06:00:00Z')).toBe('welcome');
        expect(playing([welcome], '2027-03-29T17:59:00Z')).toBe('welcome');
        expect(playing([welcome], '2027-03-29T18:00:00Z')).toBeNull();
        // A time the clock skips is read after the change; a time it repeats, the first.
        expect(zonedInstant('2027-03-28', time('01:30'), SCHEDULE_TIME_ZONE)).toBe(
            at('2027-03-28T01:30:00Z')
        );
        expect(zonedInstant('2027-10-31', time('01:30'), SCHEDULE_TIME_ZONE)).toBe(
            at('2027-10-31T00:30:00Z')
        );
    });

    test('a loop that is off keeps its schedule but never plays', () => {
        const off = loop('welcome', welcome.schedule, false);
        expect(playing([off], '2027-01-18T12:00:00Z')).toBeNull();
    });

    test('the next change is the next start or end of a time', () => {
        const evening = loop('evening', [entry('e', [3], '17:00', '21:30')]);
        expect(nextChange([welcome, evening], at('2027-01-21T12:00:00Z'))).toBe(
            at('2027-01-21T17:00:00Z')
        );
        expect(nextChange([welcome, evening], at('2027-01-21T17:00:00Z'))).toBe(
            at('2027-01-21T19:00:00Z')
        );
        expect(nextChange([welcome, evening], at('2027-01-21T21:30:00Z'))).toBe(
            at('2027-01-22T07:00:00Z')
        );
        expect(nextChange([loop('off', welcome.schedule, false)], 0)).toBeNull();
    });
});

describe('overlaps', () => {
    const welcome = loop('welcome', [entry('w', weekdays, '07:00', '19:00', { addedAt: 1 })]);
    // Open evening on Thursday 21 January 2027, added later.
    const evening = loop('evening', [
        entry('e', [0, 1, 2, 3, 4, 5, 6], '17:00', '21:30', {
            firstDate: '2027-01-21',
            lastDate: '2027-01-21',
            addedAt: 2
        })
    ]);

    test('the time that joined the schedule first keeps playing until an operator resolves it', () => {
        expect(playing([welcome, evening], '2027-01-21T16:59:00Z')).toBe('welcome');
        expect(playing([evening, welcome], '2027-01-21T17:00:00Z')).toBe('welcome');
        expect(playing([welcome, evening], '2027-01-21T18:59:00Z')).toBe('welcome');
        expect(playing([welcome, evening], '2027-01-21T19:00:00Z')).toBe('evening');
        expect(playing([welcome, evening], '2027-01-21T21:29:00Z')).toBe('evening');
        expect(playing([welcome, evening], '2027-01-21T21:30:00Z')).toBeNull();
        // Joined first: Open evening keeps the display from 17:00.
        const earlier = loop('evening', [{ ...evening.schedule[0], addedAt: 0 }]);
        expect(playing([welcome, earlier], '2027-01-21T17:00:00Z')).toBe('evening');
    });

    test('a one-off overlap names its date and the hours the two meet', () => {
        const found = scheduleOverlaps(evening, [welcome], at('2027-01-18T12:00:00Z'));
        expect(found).toMatchObject([
            {
                wallId: 'lobby',
                loopId: 'welcome',
                start: at('2027-01-21T17:00:00Z'),
                end: at('2027-01-21T19:00:00Z'),
                weekly: false
            }
        ]);
        expect(describeOverlap(found[0])).toBe('Thursday 21 January 2027, 17:00–19:00');
        // The other side sees the same meeting.
        expect(scheduleOverlaps(welcome, [evening], at('2027-01-18T12:00:00Z'))).toMatchObject([
            { loopId: 'evening', start: at('2027-01-21T17:00:00Z') }
        ]);
    });

    test('a weekly overlap names its days', () => {
        const lunch = loop('lunch', [entry('l', [1, 3, 5], '12:00', '14:00')]);
        const found = scheduleOverlaps(lunch, [welcome], at('2027-01-18T00:00:00Z'));
        expect(found).toHaveLength(1);
        expect(describeOverlap(found[0])).toBe('Tuesday and Thursday, 12:00–14:00');
    });

    test('times that only touch do not overlap, nor do other displays, past dates or loops that are off', () => {
        const now = at('2027-01-18T00:00:00Z');
        const after = loop('after', [entry('a', weekdays, '19:00', '23:00')]);
        expect(scheduleOverlaps(after, [welcome], now)).toEqual([]);
        const elsewhere = loop('elsewhere', [
            entry('x', weekdays, '08:00', '09:00', { wallIds: ['atrium'] })
        ]);
        expect(scheduleOverlaps(elsewhere, [welcome], now)).toEqual([]);
        expect(scheduleOverlaps(evening, [welcome], at('2027-01-22T00:00:00Z'))).toEqual([]);
        expect(scheduleOverlaps(evening, [loop('welcome', welcome.schedule, false)], now)).toEqual(
            []
        );
    });
});

describe('schedule entries', () => {
    test('read in words', () => {
        expect(describeEntry(entry('w', weekdays, '07:00', '19:00'))).toBe(
            'Monday to Friday, 07:00–19:00'
        );
        expect(describeEntry(entry('n', [0, 1, 2, 3, 4, 5, 6], '19:00', '07:00'))).toBe(
            'Every day, 19:00–07:00'
        );
        expect(
            describeEntry(
                entry('c', [5, 6], '00:00', '24:00', {
                    firstDate: '2026-12-24',
                    lastDate: '2027-01-02'
                })
            )
        ).toBe('Saturday and Sunday, all day, 24 December 2026 to 2 January 2027');
        expect(
            describeEntry(
                entry('o', [3], '17:00', '21:30', {
                    firstDate: '2027-01-21',
                    lastDate: '2027-01-21'
                })
            )
        ).toBe('Thursday 21 January 2027, 17:00–21:30');
    });

    test('keep when they joined what plays; new ones join now', () => {
        const old = entry('w', weekdays, '07:00', '19:00', { addedAt: 5 });
        const stamped = stampSchedule(
            [{ ...old, addedAt: 0, toMinute: time('18:00') }, entry('new', [6], '10:00', '11:00')],
            [old],
            99
        );
        expect(stamped.map((e) => e.addedAt)).toEqual([5, 99]);
    });
});
