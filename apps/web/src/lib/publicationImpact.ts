import type { publicationImpact } from '~/server/workspace/impact';

import { workspace } from './workspaceClient';
export type Impact = Awaited<ReturnType<typeof publicationImpact>>;

/** What a publication changes for services, tasks, walls and checkpoints, one line each. */
export function impactLines(i: Impact) {
    const source = (sha: string | null, settings?: number) =>
        sha ? sha.slice(0, 10) + ' · settings ' + (settings ?? '—') : 'no code';
    const lines = [
        i.primary
            ? 'This presentation’s release decides which services run for every display.'
            : 'Services keep running from the Gallery presentation’s release.'
    ];
    if (i.before || i.after)
        lines.push(
            'Code: ' + source(i.before, i.settingsBefore) + ' → ' + source(i.after, i.settingsAfter)
        );
    for (const [label, items] of [
        ['Services that start', i.started],
        ['Services that stop', i.stopped],
        ['Services that continue', i.retained],
        ['Services that stay paused', i.paused],
        ['Saved states the new code can’t read', i.incompatible]
    ] as const)
        if (items.length) lines.push(label + ': ' + items.join(', '));
    if (i.tasksBefore.length || i.tasksAfter.length)
        lines.push(
            'Scheduled tasks: ' +
                (i.tasksBefore.join(', ') || 'none') +
                ' → ' +
                (i.tasksAfter.join(', ') || 'none')
        );
    if (i.walls) lines.push('Displays that keep what they show: ' + i.wallNames.join(', '));
    if (i.incompatible.length)
        lines.push(
            'Saved states the new code can’t read are replaced when it next saves. Publishing an earlier release can’t bring that data back.'
        );
    return lines;
}

/**
 * The impact of publishing or unpublishing a format, checked against what the person saw.
 * Returns null when nothing beyond the Gallery changes, so no list is needed.
 */
export async function loadPublicationImpact(
    project: string,
    stage: string,
    action: 'publish' | 'unpublish',
    expected: string | null,
    primary: boolean
) {
    const impact = await workspace<Impact>(
        project,
        'impact?' + new URLSearchParams({ stage, action })
    );
    if (impact.published !== expected || impact.primary !== primary)
        throw Error('Someone else published meanwhile. Choose Check again before publishing.');
    if (!impact.before && !impact.after && !impact.walls) return null;
    return impactLines(impact);
}
