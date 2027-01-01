import { CaretLeftIcon, CaretRightIcon, WarningIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
import { cn } from '@repo/ui/lib/utils';
import { useEffect, useState } from 'react';

import {
    addDays,
    DAY_NAMES,
    formatDay,
    formatMinute,
    localDate,
    localMinute,
    playingAt,
    SCHEDULE_TIME_ZONE,
    wallOccurrences,
    weekday,
    zonedInstant,
    type ScheduledLoop
} from '~/lib/signageSchedule';

/**
 * One stretch of a day on a display: what plays, or nothing. Overlaps are refused before they
 * play (GAL-65), so `overlaps` holds the loops a planned time would meet.
 */
interface Stretch {
    start: number;
    end: number;
    loopId: string | null;
    overlaps: string[];
}

/** A day on a display cut where anything starts or ends, then joined where nothing changes. */
function stretches(
    loops: readonly ScheduledLoop[],
    wallId: string,
    from: number,
    to: number,
    highlight?: string
) {
    const found = wallOccurrences(loops, wallId, from, to);
    const edges = [
        ...new Set([
            from,
            to,
            ...found.flatMap((o) => [o.start, o.end]).filter((t) => t > from && t < to)
        ])
    ].sort((a, b) => a - b);
    const out: Stretch[] = [];
    for (let i = 0; i + 1 < edges.length; i++) {
        const [start, end] = [edges[i], edges[i + 1]];
        const covering = found.filter((o) => o.start <= start && start < o.end);
        const loopId = covering.some((o) => o.loopId === highlight)
            ? highlight!
            : (playingAt(loops, wallId, start)?.loopId ?? null);
        const overlaps = [
            ...new Set(covering.map((o) => o.loopId).filter((id) => id !== loopId))
        ].sort();
        const last = out.at(-1);
        if (last && last.loopId === loopId && last.overlaps.join() === overlaps.join())
            last.end = end;
        else out.push({ start, end, loopId, overlaps });
    }
    return out;
}

const pct = (part: number, whole: number) => `${((part / whole) * 100).toFixed(3)}%`;

/**
 * A display's week (GAL-64, A09): one 24-hour track a day with what plays, "Nothing scheduled:
 * blank" between, a planned time's overlaps marked (GAL-65) and a line at now. The same blocks are listed below
 * for a screen reader or a finger (AUT-116). `highlight` is the loop being planned.
 */
export function ScheduleWeek({
    wallId,
    wallName,
    loops,
    highlight
}: {
    wallId: string;
    wallName: string;
    loops: readonly ScheduledLoop[];
    highlight?: string;
}) {
    const zone = SCHEDULE_TIME_ZONE;
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 60_000);
        return () => clearInterval(timer);
    }, []);
    const today = localDate(now, zone);
    const [monday, setMonday] = useState(() => addDays(today, -weekday(today)));
    const names = new Map(loops.map((loop) => [loop.id, loop.name]));
    const days = Array.from({ length: 7 }, (_, i) => {
        const date = addDays(monday, i);
        const from = zonedInstant(date, 0, zone);
        const to = zonedInstant(addDays(date, 1), 0, zone);
        return { date, from, to, parts: stretches(loops, wallId, from, to, highlight) };
    });
    const label = (part: Stretch) => {
        if (!part.loopId) return 'Nothing scheduled: blank';
        const name = names.get(part.loopId) ?? 'A loop';
        return part.overlaps.length
            ? `${[name, ...part.overlaps.map((id) => names.get(id) ?? 'a loop')].join(' and ')} overlap`
            : name;
    };
    const times = (part: Stretch) =>
        `${formatMinute(localMinute(part.start, zone))}–${formatMinute(localMinute(part.end, zone) || 1440)}`;
    const title =
        monday === addDays(today, -weekday(today)) ? 'this week' : `week of ${formatDay(monday)}`;
    return (
        <section aria-label={`${wallName}, ${title}`} className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
                <h3 className="flex-1 font-semibold">
                    {wallName}, {title}
                </h3>
                <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label="Previous week"
                    onClick={() => setMonday(addDays(monday, -7))}
                >
                    <CaretLeftIcon />
                </Button>
                <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label="Next week"
                    onClick={() => setMonday(addDays(monday, 7))}
                >
                    <CaretRightIcon />
                </Button>
            </div>
            <figure aria-label={`${wallName} schedule for the week, listed below`}>
                <div
                    aria-hidden
                    className="grid grid-cols-[72px_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5"
                >
                    {days.map((day) => (
                        <div key={day.date} className="contents">
                            <span
                                className={cn(
                                    'font-mono text-ui text-text-2',
                                    day.date === today && 'font-semibold text-text'
                                )}
                            >
                                {DAY_NAMES[weekday(day.date)].slice(0, 3)}{' '}
                                {Number(day.date.slice(8))}
                            </span>
                            <div className="relative h-6 overflow-hidden rounded-[3px] bg-hover">
                                {day.parts.map((part) =>
                                    part.loopId ? (
                                        <span
                                            key={part.start}
                                            title={`${label(part)}, ${times(part)}`}
                                            className={cn(
                                                'absolute inset-y-0 truncate rounded-[3px] px-1.5 text-ui leading-6',
                                                part.loopId === highlight
                                                    ? 'bg-accent-bg text-accent-text ring-1 ring-accent ring-inset'
                                                    : 'bg-text-3/35',
                                                part.overlaps.length &&
                                                    'ring-2 ring-warn ring-inset'
                                            )}
                                            style={{
                                                left: pct(part.start - day.from, day.to - day.from),
                                                width: pct(
                                                    part.end - part.start,
                                                    day.to - day.from
                                                ),
                                                ...(part.overlaps.length
                                                    ? {
                                                          backgroundImage:
                                                              'repeating-linear-gradient(135deg, var(--warn-bg) 0 4px, transparent 4px 8px)'
                                                      }
                                                    : {})
                                            }}
                                        >
                                            {names.get(part.loopId)}
                                        </span>
                                    ) : null
                                )}
                                {now >= day.from && now < day.to ? (
                                    <span
                                        aria-hidden
                                        className="absolute inset-y-0 w-0.5 bg-err"
                                        style={{ left: pct(now - day.from, day.to - day.from) }}
                                    />
                                ) : null}
                            </div>
                        </div>
                    ))}
                    <span />
                    <div className="relative h-4 font-mono text-ui text-text-2">
                        {[0, 6, 12, 18, 24].map((hour) => (
                            <span
                                key={hour}
                                className={cn(
                                    'absolute',
                                    hour === 0
                                        ? ''
                                        : hour === 24
                                          ? '-translate-x-full'
                                          : '-translate-x-1/2'
                                )}
                                style={{ left: pct(hour, 24) }}
                            >
                                {String(hour).padStart(2, '0')}:00
                            </span>
                        ))}
                    </div>
                </div>
            </figure>
            <ul aria-label="Scheduled blocks" className="flex flex-col text-ui">
                {days.flatMap((day) =>
                    day.parts.map((part) => (
                        <li
                            key={`${day.date}:${part.start}`}
                            className="grid grid-cols-[minmax(0,12rem)_minmax(0,1fr)_auto] items-center gap-3 border-b border-line py-1 last:border-b-0"
                        >
                            <span className="truncate">
                                {DAY_NAMES[weekday(day.date)]}{' '}
                                {formatDay(day.date).replace(/ \d{4}$/, '')}
                            </span>
                            <span
                                className={cn(
                                    'flex min-w-0 items-center gap-1.5',
                                    !part.loopId && 'text-text-2'
                                )}
                            >
                                {part.overlaps.length ? (
                                    <WarningIcon
                                        className="size-3.5 shrink-0 text-warn"
                                        aria-label="Overlap"
                                    />
                                ) : null}
                                <span className="truncate">{label(part)}</span>
                            </span>
                            <span className="font-mono text-text-2">{times(part)}</span>
                        </li>
                    ))
                )}
            </ul>
        </section>
    );
}
