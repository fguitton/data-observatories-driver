import type { SignageSlideEntry } from '@repo/db/documents';
import type { SignageScheduleEntry } from '@repo/db/schema';

import { scheduledWalls } from '~/lib/signageSchedule';

type Loop = {
    entries: readonly SignageSlideEntry[];
    defaultDisplayDurationMs: number;
    enabled: boolean;
    schedule: readonly SignageScheduleEntry[];
};

/** How long an entry shows, in whole seconds: its own time or the loop's default. */
export const entrySeconds = (
    loop: Pick<Loop, 'defaultDisplayDurationMs'>,
    entry: SignageSlideEntry
) => Math.max(1, Math.round((entry.displayDurationMs ?? loop.defaultDisplayDurationMs) / 1000));

export const formatSeconds = (total: number) =>
    total >= 60
        ? `${Math.floor(total / 60)} min${total % 60 ? ` ${total % 60} s` : ''}`
        : `${total} s`;

export const loopLength = (loop: Loop) =>
    formatSeconds(loop.entries.reduce((sum, entry) => sum + entrySeconds(loop, entry), 0));

/** Where a loop stands for its owner: Operations decides when and where it plays (decision 4). */
export function loopStatus(loop: Loop): { label: string; tone: 'neutral' | 'warn' | 'ok' } {
    if (!loop.entries.length) return { label: 'Empty', tone: 'warn' };
    const displays = scheduledWalls([loop]).length;
    if (loop.enabled && displays)
        return {
            label: `Scheduled on ${displays} ${displays === 1 ? 'display' : 'displays'}`,
            tone: 'ok'
        };
    return { label: 'Not scheduled', tone: 'neutral' };
}
