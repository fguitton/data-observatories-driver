import { WarningIcon } from '@phosphor-icons/react';
import type { SignageSlideEntry } from '@repo/db/documents';

import { PublishedStill } from './PublishedStill';

type EntryStatus = {
    entry: SignageSlideEntry;
    valid: boolean;
    reason?: string;
    projectName?: string;
    stageName?: string;
    slideName?: string;
    commitId?: string;
};

const seconds = (ms: number) => `${Number((ms / 1_000).toFixed(1))} s`;

/**
 * A loop's slides in order, how long each shows and what keeps one from playing. Owners change a
 * loop in Studio; Operations sees it here (GAL-63).
 */
export function SignageEntryList({
    label,
    entries,
    statuses,
    defaultDisplayDurationMs,
    defaultGapDurationMs
}: {
    label: string;
    entries: readonly SignageSlideEntry[];
    statuses: EntryStatus[];
    defaultDisplayDurationMs: number;
    defaultGapDurationMs: number;
}) {
    const statusByEntryId = new Map(statuses.map((status) => [status.entry.id, status]));
    return (
        <ol aria-label={label} className="space-y-2">
            {entries.map((entry, index) => {
                const status = statusByEntryId.get(entry.id);
                const gap = entry.gapDurationMs ?? defaultGapDurationMs;
                return (
                    <li
                        key={entry.id}
                        className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-lg border bg-panel p-3 shadow-xs"
                    >
                        <span className="font-mono text-ui text-text-2">{index + 1}</span>
                        <div className="min-w-0">
                            {status?.valid && status.commitId && (
                                <PublishedStill
                                    project={entry.projectId}
                                    commit={status.commitId}
                                    slide={entry.slideId}
                                    className="float-left mr-3 block h-12 w-10 overflow-hidden rounded"
                                />
                            )}
                            <div className="truncate text-sm font-medium">
                                {status?.slideName ?? entry.slideId}
                            </div>
                            <div className="truncate text-xs text-text-2">
                                {status?.projectName ?? entry.projectId}
                                {status?.stageName ? ` · ${status.stageName}` : ''}
                            </div>
                            {status && !status.valid && (
                                <div className="mt-1 flex items-center gap-1 text-xs text-amber-600">
                                    <WarningIcon /> Skipped: {status.reason}
                                </div>
                            )}
                        </div>
                        <span className="font-mono text-ui text-text-2">
                            {seconds(entry.displayDurationMs ?? defaultDisplayDurationMs)}
                            {gap ? `, then ${seconds(gap)} pause` : ''}
                        </span>
                    </li>
                );
            })}
        </ol>
    );
}
