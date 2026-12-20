import type { SignageScheduleEntry } from '@repo/db/schema';

/**
 * Signage schedules (GAL-64): which published loop plays on which display, and when. An entry
 * repeats every week on its days, from one local time to another, between two optional dates.
 * Times are wall-clock times in the entry's time zone, so a loop set for 07:00 starts at 07:00 on
 * both sides of a daylight saving change.
 */

/**
 * The time zone schedules are kept in: the installation's (PLT-58 names Europe/London). The
 * installation setting (A07 *Time zone*) is not built yet, and nobody chooses an entry's zone.
 */
export const SCHEDULE_TIME_ZONE = 'Europe/London';

export const DAY_NAMES = [
    'Monday',
    'Tuesday',
    'Wednesday',
    'Thursday',
    'Friday',
    'Saturday',
    'Sunday'
] as const;

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** What the model needs of a loop: whether it is on, and its schedule. */
export interface ScheduledLoop {
    id: string;
    name: string;
    enabled: boolean;
    schedule: readonly SignageScheduleEntry[];
}

/** One time an entry plays: from `start` until just before `end` (epoch ms). */
export interface Occurrence {
    loopId: string;
    entryId: string;
    /** The local date it starts on. */
    date: string;
    start: number;
    end: number;
    addedAt: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string) {
    let format = formatters.get(timeZone);
    if (!format) {
        format = new Intl.DateTimeFormat('en-GB', {
            timeZone,
            hourCycle: 'h23',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });
        formatters.set(timeZone, format);
    }
    return format;
}

/** The wall-clock date and time of an instant in a zone, as if it were UTC. */
function wallClock(at: number, timeZone: string) {
    const part: Record<string, number> = {};
    for (const { type, value } of formatter(timeZone).formatToParts(new Date(at)))
        if (type !== 'literal') part[type] = Number(value);
    return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second);
}

/** How far the zone's clock is ahead of UTC at an instant, in ms. */
const offset = (at: number, timeZone: string) =>
    wallClock(Math.floor(at / 1000) * 1000, timeZone) - Math.floor(at / 1000) * 1000;

const dateKey = (utcMidnight: number) => new Date(utcMidnight).toISOString().slice(0, 10);
const dateMs = (date: string) => Date.parse(`${date}T00:00:00Z`);

/** The local date of an instant in a zone. */
export const localDate = (at: number, timeZone: string) =>
    dateKey(Math.floor(wallClock(at, timeZone) / DAY_MS) * DAY_MS);

/** Minutes after local midnight of an instant in a zone. */
export const localMinute = (at: number, timeZone: string) =>
    Math.floor((wallClock(at, timeZone) % DAY_MS) / MINUTE_MS);

/** The day of the week of a local date, 0 Monday to 6 Sunday. */
export const weekday = (date: string) => (new Date(dateMs(date)).getUTCDay() + 6) % 7;

/** A local date moved by whole days. */
export const addDays = (date: string, days: number) => dateKey(dateMs(date) + days * DAY_MS);

/**
 * The instant a local date and time happens in a zone. A time that a clock change skips is read
 * after the change (01:30 on a spring-forward night is 02:30); a time that happens twice is the
 * first one.
 */
export function zonedInstant(date: string, minute: number, timeZone: string) {
    const local = dateMs(date) + minute * MINUTE_MS;
    const before = offset(local - DAY_MS, timeZone);
    const after = offset(local + DAY_MS, timeZone);
    const fits = [local - before, local - after].filter(
        (candidate) => candidate + offset(candidate, timeZone) === local
    );
    return fits.length ? Math.min(...fits) : local - before;
}

/** Every time an entry plays that overlaps [from, to). */
export function occurrences(
    loopId: string,
    entry: SignageScheduleEntry,
    from: number,
    to: number
): Occurrence[] {
    const found: Occurrence[] = [];
    // An entry that runs past midnight can reach `from` from the day before.
    const last = localDate(to, entry.timeZone);
    for (let date = addDays(localDate(from, entry.timeZone), -1); date <= last;) {
        if (
            entry.days.includes(weekday(date)) &&
            (!entry.firstDate || date >= entry.firstDate) &&
            (!entry.lastDate || date <= entry.lastDate)
        ) {
            const start = zonedInstant(date, entry.fromMinute, entry.timeZone);
            const end = zonedInstant(
                date,
                entry.toMinute > entry.fromMinute ? entry.toMinute : entry.toMinute + 1440,
                entry.timeZone
            );
            if (start < to && end > from && end > start)
                found.push({
                    loopId,
                    entryId: entry.id,
                    date,
                    start,
                    end,
                    addedAt: entry.addedAt
                });
        }
        date = addDays(date, 1);
    }
    return found;
}

/** Every time the loops that are on play on a display in [from, to), in order. */
export function wallOccurrences(
    loops: readonly ScheduledLoop[],
    wallId: string,
    from: number,
    to: number
) {
    return loops
        .filter((loop) => loop.enabled)
        .flatMap((loop) =>
            loop.schedule
                .filter((entry) => entry.wallIds.includes(wallId))
                .flatMap((entry) => occurrences(loop.id, entry, from, to))
        )
        .sort((left, right) => left.start - right.start || winsOver(left, right));
}

/** In an overlap the entry that joined the schedule first keeps playing (GAL-65). */
const winsOver = (left: Occurrence, right: Occurrence) =>
    left.addedAt - right.addedAt ||
    left.loopId.localeCompare(right.loopId) ||
    left.entryId.localeCompare(right.entryId);

/**
 * What plays on a display at an instant: the scheduled time that covers it, or null for nothing
 * scheduled. When times overlap, the one that joined the schedule first plays until an operator
 * resolves the overlap (GAL-65): the later one never takes over by being later.
 */
export function playingAt(
    loops: readonly ScheduledLoop[],
    wallId: string,
    at: number
): Occurrence | null {
    const covering = wallOccurrences(loops, wallId, at, at + 1).filter(
        (occurrence) => occurrence.start <= at && at < occurrence.end
    );
    return covering.sort(winsOver)[0] ?? null;
}

/** The displays any of these loops' schedules name. */
export const scheduledWalls = (loops: readonly Pick<ScheduledLoop, 'schedule'>[]) => [
    ...new Set(loops.flatMap((loop) => loop.schedule.flatMap((entry) => entry.wallIds)))
];

/**
 * The next instant after `at` at which what plays on any of these loops' displays may change: a
 * scheduled time starting or ending. Null when nothing changes within a week and a day.
 */
export function nextChange(loops: readonly ScheduledLoop[], at: number): number | null {
    let next: number | null = null;
    for (const wallId of scheduledWalls(loops.filter((loop) => loop.enabled)))
        for (const occurrence of wallOccurrences(loops, wallId, at, at + 8 * DAY_MS))
            for (const edge of [occurrence.start, occurrence.end])
                if (edge > at && (next === null || edge < next)) next = edge;
    return next;
}

/** Two scheduled times on one display that play at once (GAL-65). */
export interface ScheduleOverlap {
    wallId: string;
    /** The other loop. */
    loopId: string;
    loopName: string;
    /** The first time they meet, from `start` to `end`. */
    start: number;
    end: number;
    /** Whether they meet again every week, rather than on one date. */
    weekly: boolean;
    /** The days of the week they meet on, 0 Monday to 6 Sunday. */
    days: number[];
    timeZone: string;
}

/**
 * Where a loop's schedule meets other loops' on the same displays, from `at` on. Only loops that
 * are on can meet: a loop that is off keeps its schedule but never plays. Operations chooses
 * which plays (decision 4); until then the time that joined the schedule first plays.
 */
export function scheduleOverlaps(
    subject: Pick<ScheduledLoop, 'id' | 'schedule'>,
    others: readonly ScheduledLoop[],
    at: number
): ScheduleOverlap[] {
    const found = new Map<string, ScheduleOverlap>();
    for (const mine of subject.schedule)
        for (const other of others) {
            if (other.id === subject.id || !other.enabled) continue;
            for (const theirs of other.schedule) {
                const walls = mine.wallIds.filter((wallId) => theirs.wallIds.includes(wallId));
                if (!walls.length) continue;
                // Both repeat every week, so a week and a day from where both can play shows them all.
                const first = [mine.firstDate, theirs.firstDate].filter(Boolean).sort().at(-1);
                const from = Math.max(at, first ? zonedInstant(first, 0, mine.timeZone) : at);
                const to = from + 8 * DAY_MS;
                const mineAt = occurrences(subject.id, mine, from, to);
                const theirsAt = occurrences(other.id, theirs, from, to);
                const meetings = mineAt.flatMap((a) =>
                    theirsAt
                        .filter((b) => a.start < b.end && b.start < a.end)
                        .map((b) => ({
                            start: Math.max(a.start, b.start, from),
                            end: Math.min(a.end, b.end)
                        }))
                );
                if (!meetings.length) continue;
                // Two times that both go on every week meet every week; otherwise name the date.
                const weekly = !mine.lastDate && !theirs.lastDate;
                const days = [
                    ...new Set(
                        meetings.map(({ start }) => weekday(localDate(start, mine.timeZone)))
                    )
                ].sort();
                for (const wallId of walls) {
                    const key = `${wallId}\0${other.id}\0${mine.id}\0${theirs.id}`;
                    found.set(key, {
                        wallId,
                        loopId: other.id,
                        loopName: other.name,
                        start: meetings[0].start,
                        end: meetings[0].end,
                        weekly,
                        days,
                        timeZone: mine.timeZone
                    });
                }
            }
        }
    return [...found.values()].sort(
        (left, right) => left.start - right.start || left.loopName.localeCompare(right.loopName)
    );
}

const pad = (n: number) => String(n).padStart(2, '0');

/** A time of day, `HH:MM`; 1440 is midnight at the end of the day. */
export const formatMinute = (minute: number) =>
    minute === 1440 ? '24:00' : `${pad(Math.floor(minute / 60) % 24)}:${pad(minute % 60)}`;

/** `HH:MM` as minutes after midnight, or null. */
export function parseMinute(text: string): number | null {
    const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (hours > 24 || minutes > 59 || (hours === 24 && minutes)) return null;
    return hours * 60 + minutes;
}

/** Days of the week in words: "Every day", "Monday to Friday", "Monday and Thursday". */
export function dayList(days: readonly number[]) {
    const sorted = [...new Set(days)].sort();
    if (sorted.length === 7) return 'Every day';
    const consecutive = sorted.every((day, index) => index === 0 || day === sorted[index - 1] + 1);
    if (consecutive && sorted.length >= 3)
        return `${DAY_NAMES[sorted[0]]} to ${DAY_NAMES[sorted.at(-1)!]}`;
    const names = sorted.map((day) => DAY_NAMES[day]);
    return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
}

const MONTHS = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December'
] as const;

/** A local date in words: "22 January 2027". */
export const formatDay = (date: string) =>
    `${Number(date.slice(8, 10))} ${MONTHS[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}`;

/** A local date with its day of the week: "Thursday 22 January 2027". */
export const formatDate = (date: string) => `${DAY_NAMES[weekday(date)]} ${formatDay(date)}`;

/** An entry in words: "Monday to Friday, 07:00–19:00, from 6 January 2027". */
export function describeEntry(entry: SignageScheduleEntry) {
    const times =
        entry.fromMinute === 0 && entry.toMinute === 1440
            ? 'all day'
            : `${formatMinute(entry.fromMinute)}–${formatMinute(entry.toMinute)}`;
    if (entry.firstDate && entry.firstDate === entry.lastDate)
        return `${formatDate(entry.firstDate)}, ${times}`;
    const dates =
        entry.firstDate && entry.lastDate
            ? `, ${formatDay(entry.firstDate)} to ${formatDay(entry.lastDate)}`
            : entry.firstDate
              ? `, from ${formatDay(entry.firstDate)}`
              : entry.lastDate
                ? `, until ${formatDay(entry.lastDate)}`
                : '';
    return `${dayList(entry.days)}, ${times}${dates}`;
}

/** An overlap's times in words: "Thursdays 17:00–19:00" or "Thursday 22 January 2027 17:00–19:00". */
export function describeOverlap(overlap: ScheduleOverlap) {
    const from = formatMinute(localMinute(overlap.start, overlap.timeZone));
    const to = formatMinute(localMinute(overlap.end, overlap.timeZone) || 1440);
    if (!overlap.weekly)
        return `${formatDate(localDate(overlap.start, overlap.timeZone))}, ${from}–${to}`;
    return `${dayList(overlap.days)}, ${from}–${to}`;
}

/**
 * The schedule as it joins what plays: entries already playing keep when they joined, new ones
 * join now. That order decides overlaps (GAL-65), so nobody can claim an earlier place.
 */
export function stampSchedule(
    next: readonly SignageScheduleEntry[],
    playing: readonly SignageScheduleEntry[],
    now: number
): SignageScheduleEntry[] {
    const joined = new Map(playing.map((entry) => [entry.id, entry.addedAt]));
    return next.map((entry) => ({ ...entry, addedAt: joined.get(entry.id) ?? now }));
}

const entryKey = (entry: SignageScheduleEntry) =>
    [
        entry.id,
        [...entry.wallIds].sort().join(','),
        [...entry.days].sort().join(','),
        entry.fromMinute,
        entry.toMinute,
        entry.firstDate ?? '',
        entry.lastDate ?? '',
        entry.timeZone
    ].join('\0');

/** Whether two schedules play the same times on the same displays; when each joined aside. */
export const sameSchedule = (
    left: readonly SignageScheduleEntry[],
    right: readonly SignageScheduleEntry[]
) =>
    left.length === right.length &&
    left
        .map(entryKey)
        .sort()
        .every((key, index) => key === right.map(entryKey).sort()[index]);
