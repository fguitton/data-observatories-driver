import { expect, test } from 'bun:test';

import {
    branchState,
    divergenceDetail,
    codeVersion,
    experimentChip,
    shortCommit,
    type BranchDivergence
} from '../../src/lib/branchState';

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
    expect(branchState({ key: '', dirty: false, commit: 'c1' })).toBe(
        'All changes saved as versions'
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
