import type { publicationImpact } from '~/server/workspace/impact';

import { workspace } from './workspaceClient';
export type Impact = Awaited<ReturnType<typeof publicationImpact>>;

/** How the code changes, in words: version ids belong in the technical details. */
function codeChange(i: Impact) {
    if (!i.before && !i.after) return null;
    if (!i.before) return 'Adds code to this presentation.';
    if (!i.after) return 'Removes this presentation’s code.';
    if (i.before !== i.after) return 'Changes the code.';
    return i.settingsBefore === i.settingsAfter
        ? 'The code stays the same.'
        : 'Changes the code’s settings.';
}

/** What a publication changes for services, tasks, walls and checkpoints, one line each. */
export function impactLines(i: Impact) {
    const lines = [
        i.primary
            ? 'This presentation’s release decides which services run for every display.'
            : 'Services keep running from the Gallery presentation’s release.'
    ];
    const code = codeChange(i);
    if (code) lines.push(code);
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

/** One program of a release in words, such as “Welcome element · not on any slide yet”. */
export function programSummary(p: {
    kind: string;
    name: string;
    uses: string[];
    dependencies?: string[];
}) {
    const name = p.kind === 'controller' && p.name === 'Project' ? 'Project' : p.name;
    const where = p.uses.length
        ? 'on ' + p.uses.length + (p.uses.length === 1 ? ' slide' : ' slides')
        : p.kind === 'element' || p.kind === 'slide'
          ? 'not on any slide yet'
          : 'runs for the whole presentation';
    const files = p.dependencies?.length
        ? ' · uses ' +
          p.dependencies.length +
          (p.dependencies.length === 1 ? ' other file' : ' other files')
        : '';
    return name + ' ' + p.kind + ' · ' + where + files;
}
