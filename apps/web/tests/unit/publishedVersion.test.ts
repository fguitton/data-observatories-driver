import { expect, test } from 'bun:test';

import {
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

test('a code version saved in Source can be published: main’s current slides with the latest code are offered (row 2)', () => {
    const stage = { headCommitId: 'head', publishedCommitId: 'v1' };
    const rows = [
        commit('v1', 'wide', 1),
        commit('head', 'wide', 2, { isMutableHead: true, parentId: 'v1' })
    ];
    const versions = versionsOf(rows, stage);
    // Only the published version is saved: without code there is nothing new to offer.
    expect(publishChoices(versions, stage, false)).toEqual([]);
    expect(publishChoices(versions, stage, true).map((v) => [v.id, v.working])).toEqual([
        ['head', true]
    ]);
});
