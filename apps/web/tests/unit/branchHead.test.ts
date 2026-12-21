import { beforeEach, expect, mock, test } from 'bun:test';

import { auditStub, collectionsStub, uploadTokensStub } from './serverStubs';

// A branch's working copy is made from the commits and heads given; the database stays out
// (commits.workingCopy.db.test.ts checks the index itself).
const branch = 'a'.repeat(32);
let origin: { baseVersion?: string; pending?: boolean } | undefined;
let commits: Record<string, unknown>[] = [];
const project = {
    id: 'project',
    stages: [{ id: 'main-format', headCommitId: 'main-head' }, { id: 'new-format' }]
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
mock.module('../../src/server/collections', () =>
    collectionsStub({
        dbCol: {
            versions: {
                findById: async (id: string) =>
                    id === 'version-one'
                        ? {
                              id,
                              projectId: project.id,
                              snapshots: [{ commitId: 'v1', stageId: 'main-format' }]
                          }
                        : null
            },
            projects: { findById: async () => project },
            commits: {
                findByProjectStage: async (projectId: string, stageId: string) => {
                    await tick();
                    return commits.filter(
                        (c) => c.projectId === projectId && c.stageId === stageId
                    );
                },
                findById: async (id: string) => commits.find((c) => c.id === id) ?? null,
                // As the unique working-copy index does: the second insert gets the first copy.
                insertBranchWorkingCopy: async (doc: Record<string, unknown>) => {
                    await tick();
                    const existing = commits.find(
                        (c) =>
                            c.isMutableHead &&
                            c.projectId === doc.projectId &&
                            c.stageId === doc.stageId &&
                            c.workspaceBranch === doc.workspaceBranch
                    );
                    if (existing) return { commit: existing, created: false };
                    const commit = { ...doc, id: 'commit-' + commits.length };
                    commits.push(commit);
                    return { commit, created: true };
                }
            }
        },
        collections: { workspace: { heads: { findOne: async () => ({ _id: 'head', origin }) } } }
    })
);
const audits: string[] = [];
mock.module('../../src/server/audit', () => ({
    ...auditStub(),
    logAuditSuccess: async (entry: { action: string }) => void audits.push(entry.action)
}));
mock.module('../../src/lib/uploadTokens', uploadTokensStub);

const { openBranchHead } = await import('../../src/server/projects');

beforeEach(() => {
    audits.length = 0;
    origin = undefined;
    commits = [
        {
            id: 'main-head',
            projectId: 'project',
            stageId: 'main-format',
            isMutableHead: true,
            content: { slides: [{ id: 's', order: 0, name: 'Intro', layers: [] }] }
        }
    ];
});

test('two openings at once make one working copy for the branch', async () => {
    const opened = await Promise.all([
        openBranchHead('project', 'main-format', branch, 'editor@test.local'),
        openBranchHead('project', 'main-format', branch, 'editor@test.local')
    ]);
    const copies = commits.filter((c) => c.workspaceBranch === branch);
    expect(copies).toHaveLength(1);
    expect(opened).toEqual([copies[0]!.id as string, copies[0]!.id as string]);
    expect(audits.filter((a) => a === 'BRANCH_HEAD_CREATED')).toHaveLength(1);
});

test("a branch's copy of a format main has not edited yet starts with Slide 1", async () => {
    const id = await openBranchHead('project', 'new-format', branch, 'editor@test.local');
    const copy = commits.find((c) => c.id === id) as { content: { slides: { name: string }[] } };
    expect(copy.content.slides.map((s) => s.name)).toEqual(['Slide 1']);
});

test('an experiment still starts from its recorded version if main advances before first open', async () => {
    origin = { baseVersion: 'version-one' };
    commits[0]!.parentId = 'v2';
    commits.push({
        id: 'v2',
        versionId: 'version-two',
        projectId: 'project',
        stageId: 'main-format',
        isMutableHead: false,
        isAutoSave: false,
        content: { slides: [{ id: 's', order: 0, name: 'Later edit', layers: [] }] }
    });
    commits.push({
        id: 'v1',
        versionId: 'version-one',
        projectId: 'project',
        stageId: 'main-format',
        isMutableHead: false,
        isAutoSave: false,
        content: { slides: [{ id: 's', order: 0, name: 'Saved', layers: [] }] }
    });
    const id = await openBranchHead('project', 'main-format', branch, 'editor@test.local');
    const copy = commits.find((c) => c.id === id) as {
        parentId: string;
        content: { slides: { name: string }[] };
    };
    expect(copy.parentId).toBe('v1');
    expect(copy.content.slides.map((s) => s.name)).toEqual(['Saved']);
});

test('unresolved Git ancestry blocks the first visual edit rather than copying main', async () => {
    origin = { pending: true };
    await expect(
        openBranchHead('project', 'main-format', branch, 'editor@test.local')
    ).rejects.toThrow('Choose the starting slides');
    expect(commits).toHaveLength(1);
});
test('a missing recorded basis cannot fall through to a blank slide', async () => {
    origin = { baseVersion: 'missing' };
    await expect(
        openBranchHead('project', 'main-format', branch, 'editor@test.local')
    ).rejects.toThrow('starting version is missing');
    expect(commits).toHaveLength(1);
});
