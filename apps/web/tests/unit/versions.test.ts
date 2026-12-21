import { expect, test } from 'bun:test';

import { includesRelease, publishSelection, versionsOf, type Commit } from '../../src/lib/versions';

const slides = [{ id: 's1', order: 0, name: 'Slide 1', layers: [] }];
const commit = (over: Partial<Commit>) =>
    ({
        projectId: 'p',
        stageId: 'main',
        parentId: null,
        authorEmail: 'e@x.test',
        message: '',
        content: { slides },
        isAutoSave: false,
        isMutableHead: false,
        createdAt: 1000,
        updatedAt: 1000,
        ...over
    }) as Commit;

test('the working copy is unsaved only when it differs from the version it was saved as', () => {
    const saved = commit({ id: 'v1', createdAt: 2000, updatedAt: 2000 });
    const head = commit({ id: 'h', isMutableHead: true, parentId: 'v1', updatedAt: 2000 });
    const stage = { headCommitId: 'h' };
    expect(versionsOf([saved, head], stage).find((v) => v.id === 'h')!.unsaved).toBe(false);

    const edited = {
        ...head,
        // Two edits can have the same timestamp on separate gateways.
        updatedAt: 2000,
        content: { slides: [{ ...slides[0]!, name: 'Title' }] }
    };
    expect(versionsOf([saved, edited], stage).find((v) => v.id === 'h')!.unsaved).toBe(true);

    const fresh = commit({ id: 'h', isMutableHead: true });
    expect(versionsOf([fresh], stage)[0]!.unsaved).toBe(true);
});

test('release warnings follow saved ancestry, including merged and archived fixes (VER-59)', () => {
    const root = commit({ id: 'base' }),
        fix = commit({ id: 'fix', parentId: 'base', sourceArchived: true });
    const main = commit({ id: 'main', parentId: 'base' }),
        merged = commit({ id: 'merged', parentId: 'main', mergeParentId: 'fix' });
    const head = commit({ id: 'h', isMutableHead: true, parentId: 'merged' });
    const graph = [root, main, fix, merged, head];
    expect(includesRelease(graph, 'main', 'fix')).toBe(false);
    expect(includesRelease(graph, 'h', 'fix')).toBe(true);
    expect(includesRelease(graph, 'main', 'missing')).toBeNull();
});

test('publish follows the active experiment and needs an explicit choice to roll back or cross branches', () => {
    const [main, exp] = versionsOf(
        [
            commit({ id: 'm', versionNumber: 1, code: false }),
            commit({ id: 'e', workspaceBranch: 'experiment', versionNumber: 2, code: false })
        ],
        { headCommitId: null }
    );
    expect(publishSelection([exp, main], undefined, undefined)).toBe(main);
    expect(publishSelection([main, exp], 'experiment', undefined)).toBe(exp);
    expect(publishSelection([main], 'experiment', undefined)).toBeUndefined();
    expect(publishSelection([main], '', undefined, exp)).toBeUndefined();
    expect(publishSelection([main], '', 'm', exp)).toBe(main);
    expect(publishSelection([main], '', 'gone')).toBeUndefined();
    expect(
        publishSelection([{ ...exp, sourceArchived: true }], 'experiment', undefined)
    ).toBeUndefined();
});
