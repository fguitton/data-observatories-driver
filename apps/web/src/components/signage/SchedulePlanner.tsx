import { PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import type { SignageScheduleEntry, StageLayout } from '@repo/db/schema';
import { stageLayoutsEqual } from '@repo/db/schema';
import { Button } from '@repo/ui/components/button';
import {
    Dialog,
    DialogBody,
    DialogClose,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle
} from '@repo/ui/components/dialog';
import { Field, fieldDescription } from '@repo/ui/components/field';
import { Input } from '@repo/ui/components/input';
import { Severity } from '@repo/ui/components/status';
import { useState } from 'react';

import { field } from '~/components/library/ProjectLibrary';
import { ScheduleWeek } from '~/components/signage/ScheduleWeek';
import { loopNotices } from '~/lib/signageNotices';
import {
    DAY_NAMES,
    describeEntry,
    formatMinute,
    parseMinute,
    SCHEDULE_TIME_ZONE,
    scheduledWalls,
    stampSchedule,
    type ScheduledLoop
} from '~/lib/signageSchedule';

export interface ScheduleDisplay {
    wallId: string;
    name: string;
    layout: StageLayout | null;
}

/**
 * Plans where and when one loop plays (GAL-64): its times, each on some displays and days, with
 * add, change and remove; the overlap and empty-loop notices (GAL-65); and a display's week with
 * every loop on it. `onChange` receives the whole new schedule.
 */
export function SchedulePlanner({
    loop,
    playing,
    displays,
    others,
    canEdit,
    pending = false,
    onChange
}: {
    loop: {
        id: string;
        name: string;
        enabled: boolean;
        layout: StageLayout;
        entries: readonly unknown[];
        schedule: readonly SignageScheduleEntry[];
    };
    /** The loop's schedule as it plays now: times not in it would join it last. */
    playing: readonly SignageScheduleEntry[];
    displays: readonly ScheduleDisplay[];
    others: readonly ScheduledLoop[];
    canEdit: boolean;
    pending?: boolean;
    onChange: (schedule: SignageScheduleEntry[]) => void;
}) {
    const [editing, setEditing] = useState<SignageScheduleEntry | 'new' | null>(null);
    const walls = scheduledWalls([loop]);
    const [shown, setShown] = useState<string | null>(null);
    const week = shown && walls.includes(shown) ? shown : (walls[0] ?? null);
    const name = (wallId: string) => displays.find((d) => d.wallId === wallId)?.name ?? wallId;
    // Overlaps from when the planner opened on; past ones need no one's attention.
    const [openedAt] = useState(() => Date.now());
    const notices = loopNotices(loop, displays, others, openedAt);
    // The week shows this loop as planned, playing as if it were on, beside the others. A time
    // it does not play yet would join the schedule after every other (GAL-65).
    const everyone: ScheduledLoop[] = [
        {
            id: loop.id,
            name: loop.name,
            enabled: true,
            schedule: stampSchedule(loop.schedule, playing, Number.MAX_SAFE_INTEGER)
        },
        ...others.filter((other) => other.id !== loop.id)
    ];
    return (
        <div className="flex flex-col gap-4">
            {loop.schedule.length ? (
                <ul
                    aria-label="Times"
                    className="flex max-w-160 flex-col divide-y divide-line rounded-box border border-line"
                >
                    {loop.schedule.map((entry) => {
                        const text = `${entry.wallIds.map(name).join(', ')}: ${describeEntry(entry)}`;
                        return (
                            <li key={entry.id} className="flex items-center gap-2 px-3 py-2">
                                <span className="min-w-0 flex-1">{text}</span>
                                {canEdit ? (
                                    <>
                                        <Button
                                            size="icon-sm"
                                            variant="ghost"
                                            aria-label={`Change ${text}`}
                                            disabled={pending}
                                            onClick={() => setEditing(entry)}
                                        >
                                            <PencilSimpleIcon />
                                        </Button>
                                        <Button
                                            size="icon-sm"
                                            variant="ghost"
                                            aria-label={`Remove ${text}`}
                                            disabled={pending}
                                            onClick={() =>
                                                onChange(
                                                    loop.schedule.filter((e) => e.id !== entry.id)
                                                )
                                            }
                                        >
                                            <TrashIcon />
                                        </Button>
                                    </>
                                ) : null}
                            </li>
                        );
                    })}
                </ul>
            ) : (
                <p className="text-text-2">No times yet. Nothing plays this loop.</p>
            )}
            {canEdit ? (
                <Button
                    variant="outline"
                    className="self-start"
                    disabled={pending}
                    onClick={() => setEditing('new')}
                >
                    <PlusIcon /> Add a time
                </Button>
            ) : null}
            {notices.length ? (
                <ul aria-label="Notices" className="flex max-w-160 flex-col gap-2">
                    {notices.map((notice) => (
                        <li
                            key={`${notice.kind}:${notice.text}`}
                            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-ctl border border-warn bg-warn-bg px-3 py-2"
                        >
                            <Severity level="warn">{notice.title}</Severity>
                            <span className="min-w-0 flex-1">{notice.text}</span>
                        </li>
                    ))}
                </ul>
            ) : null}
            {week ? (
                <div className="flex flex-col gap-2">
                    {walls.length > 1 ? (
                        <label className="flex items-center gap-2 text-ui">
                            Week of
                            <select
                                className={field}
                                value={week}
                                onChange={(event) => setShown(event.target.value)}
                            >
                                {walls.map((wallId) => (
                                    <option key={wallId} value={wallId}>
                                        {name(wallId)}
                                    </option>
                                ))}
                            </select>
                        </label>
                    ) : null}
                    <ScheduleWeek
                        wallId={week}
                        wallName={name(week)}
                        loops={everyone}
                        highlight={loop.id}
                    />
                </div>
            ) : null}
            {editing ? (
                <TimeDialog
                    key={editing === 'new' ? 'new' : editing.id}
                    entry={editing === 'new' ? null : editing}
                    layout={loop.layout}
                    displays={displays}
                    onClose={() => setEditing(null)}
                    onSave={(entry) => {
                        setEditing(null);
                        onChange(
                            editing === 'new'
                                ? [...loop.schedule, entry]
                                : loop.schedule.map((e) => (e.id === entry.id ? entry : e))
                        );
                    }}
                />
            ) : null}
        </div>
    );
}

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

/** One time: the displays, the days of the week, from and to, and optional first and last dates. */
function TimeDialog({
    entry,
    layout,
    displays,
    onClose,
    onSave
}: {
    entry: SignageScheduleEntry | null;
    layout: StageLayout;
    displays: readonly ScheduleDisplay[];
    onClose: () => void;
    onSave: (entry: SignageScheduleEntry) => void;
}) {
    const [wallIds, setWallIds] = useState<string[]>(entry?.wallIds ?? []);
    const [days, setDays] = useState<number[]>(entry?.days ?? EVERY_DAY);
    const [from, setFrom] = useState(formatMinute(entry?.fromMinute ?? 0));
    const [to, setTo] = useState(
        entry ? (entry.toMinute === 1440 ? '24:00' : formatMinute(entry.toMinute)) : '24:00'
    );
    const [firstDate, setFirstDate] = useState(entry?.firstDate ?? '');
    const [lastDate, setLastDate] = useState(entry?.lastDate ?? '');
    const fromMinute = parseMinute(from);
    // A time input cannot say 24:00: midnight as an end is the end of the day.
    const toInput = parseMinute(to);
    const toMinute = toInput === 0 ? 1440 : toInput;
    const problem = !wallIds.length
        ? 'Choose a display.'
        : !days.length
          ? 'Choose a day.'
          : fromMinute === null || toMinute === null
            ? 'Enter a start and an end, like 07:00.'
            : fromMinute === toMinute
              ? 'A time must end after it starts.'
              : firstDate && lastDate && lastDate < firstDate
                ? 'The last date must not be before the first.'
                : null;
    const toggle = <T,>(list: T[], item: T, on: boolean) =>
        on ? [...list.filter((x) => x !== item), item] : list.filter((x) => x !== item);
    return (
        <Dialog open onOpenChange={(open) => (open ? null : onClose())}>
            <DialogContent size="md">
                <DialogHeader>
                    <DialogTitle>{entry ? 'Change a time' : 'Add a time'}</DialogTitle>
                </DialogHeader>
                <form
                    className="contents"
                    onSubmit={(event) => {
                        event.preventDefault();
                        if (problem || fromMinute === null || toMinute === null) return;
                        onSave({
                            id: entry?.id ?? crypto.randomUUID(),
                            wallIds: displays
                                .map((d) => d.wallId)
                                .filter((wallId) => wallIds.includes(wallId)),
                            days: [...days].sort(),
                            fromMinute,
                            toMinute,
                            firstDate: firstDate || null,
                            lastDate: lastDate || null,
                            timeZone: SCHEDULE_TIME_ZONE,
                            addedAt: entry?.addedAt ?? 0
                        });
                    }}
                >
                    <DialogBody className="flex flex-col gap-5">
                        <fieldset className="flex flex-col gap-1.5">
                            <legend className="mb-1.5 font-medium">Displays</legend>
                            {displays.map((display) => (
                                <label key={display.wallId} className="flex items-center gap-2">
                                    <input
                                        type="checkbox"
                                        className="accent-accent"
                                        checked={wallIds.includes(display.wallId)}
                                        onChange={(event) =>
                                            setWallIds(
                                                toggle(
                                                    wallIds,
                                                    display.wallId,
                                                    event.target.checked
                                                )
                                            )
                                        }
                                    />
                                    {display.name}
                                    {display.layout &&
                                    !stageLayoutsEqual(display.layout, layout) ? (
                                        <span className="text-ui text-text-2">
                                            Different size, {display.layout.columns} ×{' '}
                                            {display.layout.rows}
                                        </span>
                                    ) : null}
                                </label>
                            ))}
                        </fieldset>
                        <fieldset className="flex flex-col gap-1.5">
                            <legend className="mb-1.5 font-medium">Days</legend>
                            <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                                {DAY_NAMES.map((day, index) => (
                                    <label key={day} className="flex items-center gap-2">
                                        <input
                                            type="checkbox"
                                            className="accent-accent"
                                            checked={days.includes(index)}
                                            onChange={(event) =>
                                                setDays(toggle(days, index, event.target.checked))
                                            }
                                        />
                                        {day}
                                    </label>
                                ))}
                            </div>
                        </fieldset>
                        <div className="grid grid-cols-2 gap-4">
                            <Field id="time-from" label="From">
                                <Input
                                    id="time-from"
                                    type="time"
                                    value={from}
                                    onChange={(event) => setFrom(event.target.value)}
                                    required
                                />
                            </Field>
                            <Field
                                id="time-to"
                                label="To"
                                help="Before From runs past midnight. 00:00 is the end of the day."
                            >
                                <Input
                                    id="time-to"
                                    type="time"
                                    value={to === '24:00' ? '00:00' : to}
                                    aria-describedby={fieldDescription('time-to')}
                                    onChange={(event) => setTo(event.target.value)}
                                    required
                                />
                            </Field>
                            <Field id="time-first" label="First date" optional>
                                <Input
                                    id="time-first"
                                    type="date"
                                    value={firstDate}
                                    onChange={(event) => setFirstDate(event.target.value)}
                                />
                            </Field>
                            <Field id="time-last" label="Last date" optional>
                                <Input
                                    id="time-last"
                                    type="date"
                                    value={lastDate}
                                    onChange={(event) => setLastDate(event.target.value)}
                                />
                            </Field>
                        </div>
                        <p className="text-text-2">
                            Times are {SCHEDULE_TIME_ZONE.replace('Europe/', '')} time, every week.
                        </p>
                        {problem ? (
                            <p id="time-problem" className="text-text-2">
                                {problem}
                            </p>
                        ) : null}
                    </DialogBody>
                    <DialogFooter>
                        <DialogClose render={<Button type="button" variant="outline" />}>
                            Cancel
                        </DialogClose>
                        <Button
                            type="submit"
                            disabled={!!problem}
                            aria-describedby={problem ? 'time-problem' : undefined}
                        >
                            {entry ? 'Save time' : 'Add time'}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
