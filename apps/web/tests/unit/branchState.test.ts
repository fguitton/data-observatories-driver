import { expect, test } from 'bun:test';

import { canManageExperiments } from '../../src/lib/authz';
import {
    branchState,
    divergenceDetail,
    codeVersion,
    experimentActions,
    experimentChip,
    mergedMessage,
    pushedSlidesMessage,
    shortCommit,
    type BranchDivergence
} from '../../src/lib/branchState';
import { canEditIn } from '../../src/lib/projectRole';

const known = { known: true, base: 'v1' };
const d = (slides: [number, number] | null, code: [number, number] | null, release?: number) =>
    ({
        key: 'k',
        slides: slides && { ...known, ahead: slides[0], behind: slides[1] },
        code: code && { ahead: code[0], behind: code[1] },
        base: { number: 1, releaseNumber: release ?? null }
    }) as BranchDivergence;
const branch = { key: 'k', dirty: false, commit: 'c1' };

test('an experiment says how far ahead of and behind main it is, slides and code together (VER-18)', () => {
    expect(branchState(branch, d([2, 1], [1, 0]))).toBe('3 ahead, 1 behind');
    expect(divergenceDetail(d([2, 1], [1, 0]))).toBe(
        '2 slide versions and 1 code version not in main; main has 1 slide version it doesn’t'
    );
    expect(branchState(branch, d([0, 0], [0, 0]))).toBe('Level with main');
    expect(branchState(branch, d([0, 2], null))).toBe('In main · 2 behind');
    expect(branchState({ ...branch, dirty: true }, d([1, 0], null))).toBe(
        'Unsaved code changes · not a version yet'
    );
});

test('an experiment started from a release says the release is not in main until merged (VER-59)', () => {
    expect(branchState(branch, d([1, 0], null, 7))).toBe('Release 7 is not in main');
    expect(branchState(branch, d([0, 0], null, 7))).toBe('Level with main');
});

test('main says only what it knows', () => {
    expect(branchState({ key: '', dirty: false, commit: 'c1' })).toBe('Code in Git');
    expect(branchState({ key: '', dirty: false, commit: 'c1', versioned: false })).toBe(
        'Code not yet saved as a version'
    );
    expect(branchState({ key: '', dirty: false, commit: 'c1', versioned: true })).toBe(
        'Code saved as a version'
    );
    expect(branchState({ key: '', dirty: false, commit: '' })).toBe('No code yet');
});

test('the Studio bar names an experiment only off main (decision 109)', () => {
    expect(experimentChip('', 'main')).toBeNull();
    expect(experimentChip('k', 'lena/rework')).toBe('Experiment: lena/rework');
});

test('the list and the history agree on what is unsaved, slides included (row 14)', () => {
    expect(branchState({ key: '', dirty: false, commit: 'c1' }, undefined, true)).toBe(
        'Unsaved slide changes · not a version yet'
    );
    expect(branchState({ ...branch, dirty: true }, d([1, 0], null), true)).toBe(
        'Unsaved slide and code changes · not a version yet'
    );
});

test('code history shows the subject and a short tag, not the full SHA (row 14)', () => {
    const sha = 'a'.repeat(40);
    expect(codeVersion(sha + ' Title tweak')).toEqual({ commit: sha, subject: 'Title tweak' });
    expect(shortCommit(sha)).toBe('aaaaaaa');
});

test('Restore and the merge toast match who the server lets restore (VER-16)', () => {
    const project = {
        collaborators: [
            { email: 'editor@example.test', role: 'editor' as const },
            { email: 'publisher@example.test', role: 'editor' as const }
        ]
    };
    const editor = { email: 'editor@example.test', role: 'user' };
    const publisher = { email: 'publisher@example.test', role: 'user', trustedPublisher: true };
    const seen = (person: typeof editor, impersonating = false) => {
        const manage = canManageExperiments(person, impersonating);
        return {
            restore: experimentActions({
                editor: canEditIn(project, person),
                manage,
                archived: true,
                main: false
            }).restore,
            toast: mergedMessage(manage)
        };
    };
    expect(seen(editor)).toEqual({
        restore: false,
        toast: 'Merged into main and archived. Ask the experiment creator or project owner to restore it.'
    });
    expect(seen(publisher).restore).toBe(false);
    expect(canManageExperiments(editor, false, true)).toBe(true);
    expect(canManageExperiments(editor, true, true)).toBe(false);
    expect(seen({ ...editor, role: 'operator' })).toEqual({
        restore: true,
        toast: 'Merged into main and archived. Restore it from Show archived.'
    });
    // Acting as someone else, the server refuses, so nothing offers it.
    expect(seen(publisher, true).restore).toBe(false);
});

test('a push that merged another branch in Git says what happened to its slides (VER-60)', () => {
    const slides = (merged: boolean, conflicts: number, from = 'argo-floats-rework') => ({
        from,
        merged,
        conflicts,
        archived: merged && from !== 'main'
    });
    expect(pushedSlidesMessage(slides(true, 0), 'main')).toBe(
        'Merged argo-floats-rework’s slides. The branch is archived.'
    );
    expect(pushedSlidesMessage(slides(true, 0, 'main'), 'tom/legend-fix')).toBe(
        'Merged main’s slides.'
    );
    expect(pushedSlidesMessage(slides(false, 2), 'main')).toBe(
        'argo-floats-rework’s slides conflict with main’s, so they weren’t merged. argo-floats-rework stays open. Merge it into main from Versions to choose.'
    );
    expect(pushedSlidesMessage(slides(false, 1, 'main'), 'tom/legend-fix')).toBe(
        'main’s slides conflict with tom/legend-fix’s, so they weren’t merged.'
    );
    expect(pushedSlidesMessage(slides(false, 0), 'tom/legend-fix')).toBe(
        'Couldn’t merge argo-floats-rework’s slides into tom/legend-fix. argo-floats-rework stays open.'
    );
});
