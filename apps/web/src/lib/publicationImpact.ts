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
    if (i.sharedFormats.length)
        lines.push(
            'These formats share the same services and keep their own releases — ' +
                i.sharedFormats.join(', ')
        );
    if (i.signage.length)
        lines.push(
            'Signage checks the Gallery again when it next loads this presentation on ' +
                i.signage.join(', ') +
                '.'
        );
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
    if (i.ending.length)
        lines.push('Displays where the Gallery’s presentation of it ends: ' + i.ending.join(', '));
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
    if (!impact.before && !impact.after && !impact.walls && !impact.ending.length) return null;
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

/** The checks a release passed, or warns about, in the order a person reads them (row 7). */
export function publishChecks(input: {
    slides: number;
    /** Programs in the release's code; null when the version has no code. */
    programs: number | null;
    incompatible?: string[];
}) {
    const checks: { ok: boolean; text: string }[] = [
        { ok: true, text: input.slides === 1 ? '1 slide' : input.slides + ' slides' }
    ];
    if (input.programs === null) checks.push({ ok: true, text: 'No code to build' });
    else
        checks.push(
            {
                ok: true,
                text:
                    'The code builds: ' +
                    input.programs +
                    (input.programs === 1 ? ' program' : ' programs')
            },
            { ok: true, text: 'Every slide has the code it uses' }
        );
    for (const name of input.incompatible ?? [])
        checks.push({
            ok: false,
            text: name + ' starts with empty saved state: the new code can’t read the old one.'
        });
    return checks;
}

/**
 * What publishing changes, and for whom (row 7): Gallery visitors first, then displays, then
 * services and scheduled tasks. `impact` is null when no service, task or display changes.
 */
export function consequences(input: {
    version: string;
    current: string | null;
    impact: string[] | null;
}) {
    return [
        input.current
            ? 'Gallery visitors get ' + input.version + ' instead of ' + input.current + '.'
            : 'Gallery visitors get ' + input.version + '. It isn’t in the Gallery yet.',
        'Displays showing it now keep what they show until it ends.',
        ...(input.impact ?? ['No services or scheduled tasks change.'])
    ];
}
