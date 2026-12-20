import type { SignageScheduleEntry } from '@repo/db/schema';

import {
    describeOverlap,
    scheduledWalls,
    scheduleOverlaps,
    type ScheduledLoop
} from './signageSchedule';

/** A display, by name. */
export interface LoopDisplay {
    wallId: string;
    name: string;
}

export interface LoopNotice {
    kind: 'overlap' | 'empty';
    title: string;
    text: string;
}

const list = (names: string[]) =>
    names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '');

/**
 * What to know about where and when a loop plays (GAL-65, AUT-97), from its schedule and the other
 * loops' on the same displays: each time it meets another loop, and the displays an empty loop
 * would darken. Times that overlap cannot be published, approved or saved (GAL-65), so the
 * notice says so before anyone tries.
 */
export function loopNotices(
    loop: { id: string; entries: readonly unknown[]; schedule: readonly SignageScheduleEntry[] },
    displays: readonly LoopDisplay[],
    others: readonly ScheduledLoop[],
    at: number
): LoopNotice[] {
    const name = (wallId: string) => displays.find((d) => d.wallId === wallId)?.name ?? wallId;
    const notices: LoopNotice[] = scheduleOverlaps(loop, others, at).map((overlap) => ({
        kind: 'overlap',
        title: 'Overlap',
        text: `${name(overlap.wallId)}, ${describeOverlap(overlap)}, with ${overlap.loopName}. Choose other times: overlapping times cannot play.`
    }));
    const walls = scheduledWalls([loop]);
    if (!loop.entries.length && walls.length)
        notices.push({
            kind: 'empty',
            title: 'Empty loop',
            text: `${list(walls.map(name))} would go dark.`
        });
    return notices;
}
