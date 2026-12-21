import type { Divergence } from './versionGraph';

/** Where an experiment stands against main, as the server counts it (VER-18). */
export type BranchDivergence = {
    key: string;
    slides: Divergence | null;
    code: { ahead: number; behind: number } | null;
    base: { number: number | null; releaseNumber: number | null } | null;
};

/** How many versions, slides and code together, an experiment has that main has not. */
export function aheadOf(d?: BranchDivergence) {
    return (d?.slides?.ahead ?? 0) + (d?.code?.ahead ?? 0);
}

/**
 * A branch's state in the Versions list (VER-18): "2 ahead, 1 behind" counts slide and code
 * versions each side has that the other has not. A branch started from a release says so until
 * its change reaches main (VER-59). Unsaved slides or code are said first, as its history says them.
 */
export function branchState(
    branch: {
        key: string;
        dirty: boolean;
        commit: string;
        versioned?: boolean;
        settingsChanged?: boolean;
    },
    divergence?: BranchDivergence,
    slidesUnsaved = false
) {
    if (branch.dirty && slidesUnsaved) return 'Unsaved slide and code changes · not a version yet';
    if (branch.dirty) return 'Unsaved code changes · not a version yet';
    if (slidesUnsaved) return 'Unsaved slide changes · not a version yet';
    if (branch.commit && branch.versioned === false) return 'Code not yet saved as a version';
    if (branch.settingsChanged) return 'Program settings not yet saved as a version';
    if (!branch.key || !divergence)
        return branch.commit
            ? branch.versioned
                ? 'Code saved as a version'
                : 'Code in Git'
            : 'No code yet';
    const ahead = aheadOf(divergence);
    const behind = (divergence.slides?.behind ?? 0) + (divergence.code?.behind ?? 0);
    if (divergence.base?.releaseNumber && ahead)
        return 'From Release ' + divergence.base.releaseNumber + ' · ' + ahead + ' ahead';
    if (!ahead && !behind) return 'Level with main';
    if (!ahead) return 'In main · ' + behind + ' behind';
    return ahead + ' ahead, ' + behind + ' behind';
}

const part = (n: number, what: string) => n + ' ' + what + ' version' + (n === 1 ? '' : 's');
function counted(slides?: number, code?: number) {
    return [slides ? part(slides, 'slide') : '', code ? part(code, 'code') : '']
        .filter(Boolean)
        .join(' and ');
}

/** "2 slide versions and 1 code version": what an experiment has that main has not. */
export function aheadDetail(d: BranchDivergence) {
    return counted(d.slides?.ahead, d.code?.ahead);
}

/** The row's tip: what each side has that the other has not. */
export function divergenceDetail(d: BranchDivergence) {
    const ahead = aheadDetail(d);
    const behind = counted(d.slides?.behind, d.code?.behind);
    return [ahead && ahead + ' not in main', behind && 'main has ' + behind + ' it doesn’t']
        .filter(Boolean)
        .join('; ');
}

/**
 * The Studio bar's experiment chip (decision 109): nothing on main, which authors never need to
 * name, and "Experiment: name" off main.
 */
export function experimentChip(current: string, name: string) {
    return current ? 'Experiment: ' + name : null;
}

/** A Git commit as a short tag: people read versions, not 40-character SHAs (row 14). */
export function shortCommit(commit: string) {
    return commit.slice(0, 7);
}

/** One line of the code history, "<sha> <subject>", split for showing the subject first. */
export function codeVersion(line: string) {
    const space = line.indexOf(' ');
    return space < 0
        ? { commit: line, subject: 'Code version' }
        : { commit: line.slice(0, space), subject: line.slice(space + 1) || 'Code version' };
}

/**
 * What an experiment's page offers a person: Restore on an archived one, Rename and Archive on
 * the rest, only to people the server lets do it (`canManageExperiments`); merging to editors.
 */
export function experimentActions(input: {
    editor: boolean;
    manage: boolean;
    archived: boolean;
    main: boolean;
}) {
    const own = input.editor && !input.main;
    return {
        restore: own && input.manage && input.archived,
        manage: own && input.manage && !input.archived,
        merge: own && !input.archived
    };
}

/** The toast after a merge: where the archived experiment comes back from, for this person. */
export function mergedMessage(manage: boolean) {
    return manage
        ? 'Merged into main and archived. Restore it from Show archived.'
        : 'Merged into main and archived. Ask the experiment creator or project owner to restore it.';
}

/**
 * The notice after a push that merged another branch in Git (VER-60): its slides came along, or
 * they wait in Studio, where that branch stays open.
 */
export function pushedSlidesMessage(
    slides: {
        from: string;
        merged: boolean;
        conflicts: number;
        archived: boolean;
        reason?: string;
    },
    into: string
) {
    const { from } = slides;
    if (slides.merged)
        return (
            'Merged ' + from + '’s slides.' + (slides.archived ? ' The branch is archived.' : '')
        );
    if (slides.reason) return 'Slides need review. ' + slides.reason;
    const open = from === 'main' ? '' : ' ' + from + ' stays open.';
    if (!slides.conflicts) return 'Couldn’t merge ' + from + '’s slides into ' + into + '.' + open;
    return (
        from +
        '’s slides conflict with ' +
        into +
        '’s, so they weren’t merged.' +
        open +
        (into === 'main' ? ' Merge it into main from Versions to choose.' : '')
    );
}
