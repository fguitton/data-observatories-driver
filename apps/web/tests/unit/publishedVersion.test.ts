import { expect, test } from 'bun:test';

import {
    buildRefusal,
    publishChoices,
    publishedVersion,
    releaseName,
    versionsOf,
    type Commit
} from '../../src/lib/versions';

const commit = (id: string, stageId: string, createdAt: number, extra: Partial<Commit> = {}) =>
    ({
        id,
        projectId: 'project',
        stageId,
        createdAt,
        isMutableHead: false,
        isAutoSave: false,
        content: { slides: [] },
        ...extra
    }) as unknown as Commit;

test("each format's release is named from that format's own versions", () => {
    const wide = [commit('w1', 'wide', 1), commit('w2', 'wide', 2, { releaseNumber: 1 })];
    const tall = [
        commit('t1', 'tall', 1),
        commit('t2', 'tall', 2),
        commit('t3', 'tall', 3, { releaseNumber: 2, workspaceBranch: 'b', sourceName: 'poster' })
    ];
    const wideStage = { headCommitId: null, publishedCommitId: 'w2' };
    const tallStage = { headCommitId: null, publishedCommitId: 't3' };
    expect(releaseName(publishedVersion(wideStage, wide)!)).toBe('Version 2 (release 1)');
    const tallRelease = publishedVersion(tallStage, tall)!;
    expect(releaseName(tallRelease)).toBe('Version 3 (release 2)');
    expect(tallRelease.branchName).toBe('poster');
    // Another format's list cannot name it, and nothing is named before the list loads.
    expect(publishedVersion(tallStage, wide)).toBeUndefined();
    expect(publishedVersion(tallStage, undefined)).toBeUndefined();
    expect(publishedVersion({ headCommitId: null, publishedCommitId: null }, tall)).toBeUndefined();
});

test('Publish… offers saved versions that are not published, never the current slides', () => {
    const stage = { headCommitId: 'head', publishedCommitId: 'v1' };
    const rows = [
        commit('v1', 'wide', 1),
        commit('v2', 'wide', 2),
        commit('head', 'wide', 3, { isMutableHead: true, parentId: 'v2' })
    ];
    const versions = versionsOf(rows, stage);
    expect(publishChoices(versions, stage).map((v) => v.id)).toEqual(['v2']);
});

test('a snapshot saved before versions held the slides and the code can’t be published, and says what to do', () => {
    const stage = { headCommitId: null, publishedCommitId: null };
    const [old, code, plain] = versionsOf(
        [
            commit('old', 'wide', 1),
            commit('code', 'wide', 2, { code: true, build: { status: 'pending' } }),
            commit('plain', 'wide', 3, { code: false, build: { status: 'passed' } })
        ],
        stage
    ).sort((a, b) => a.number! - b.number!);
    expect(buildRefusal(old)).toEqual({
        title: 'Version 1 can’t be published',
        body: 'Version 1 was saved before Studio kept the slides and the code together, so it can’t be published. Save version saves the current slides and code as a version you can publish.'
    });
    // A version waiting to build is built by Publish; one without code needs no build.
    expect(buildRefusal({ ...plain, build: { status: 'historical' } })).not.toBeNull();
    expect(buildRefusal(code)).toBeNull();
    expect(buildRefusal(plain)).toBeNull();
});
