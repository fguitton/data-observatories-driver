import type { PublicDoc } from '@repo/db/collections';
import type { CommitDocument, ProjectStage, VersionBuild } from '@repo/db/documents';

import { divergence } from './versionGraph';

export type Commit = Omit<PublicDoc<CommitDocument>, 'content'> & {
    content?: CommitDocument['content'];
    firstSlideId?: string;
    draftChanged?: boolean;
    versionNumber?: number;
    paired?: {
        kind: import('@repo/db/documents').VersionDocument['kind'];
        git: boolean;
        source: string | null;
        parents: (number | null)[] | null;
    };
    legacyNumber?: number;
    settingsRecorded?: boolean;
    sourceName?: string;
    sourceArchived?: boolean;
    /** The author's display name, when they have one. */
    authorName?: string;
    pinnedBuild?: string;
    /** How the paired version built (VER-12); snapshots saved before versions existed have none. */
    build?: VersionBuild;
    /**
     * Whether the paired version has code: its branch had a code commit when it was saved
     * (VER-01). Undefined for a snapshot saved before versions existed.
     */
    code?: boolean;
};

export type Version = Commit & {
    /** Saved versions have one permanent project number across formats. Working copies have none. */
    number: number | null;
    /** The branch the version belongs to, by name; 'main' when it has no branch. */
    branchName: string;
    /** The format's or a branch's working copy: never published (decision 91). */
    working: boolean;
    /** A working copy that differs from the version it was last saved as; false for versions. */
    unsaved: boolean;
};

/**
 * Whether a working copy holds edits its last saved version does not. Two gateways can write at the same timestamp.
 */
function differs(head: Commit, byId: Map<string, Commit>) {
    if (head.draftChanged !== undefined) return head.draftChanged;
    const parent = head.parentId ? byId.get(head.parentId) : undefined;
    if (!parent?.content || !head.content || parent.isMutableHead || parent.isAutoSave) return true;
    return JSON.stringify(head.content.slides) !== JSON.stringify(parent.content.slides);
}

/**
 * A format's versions, newest first: saved snapshots with project numbers, and the working copies
 * (the format's own and each branch's). Autosaves are not versions.
 */
export function versionsOf(
    commits: Commit[],
    stage: Pick<ProjectStage, 'headCommitId'>
): Version[] {
    const saved = commits
        .filter((c) => !c.isMutableHead && !c.isAutoSave)
        .sort((a, b) => Number(a.createdAt) - Number(b.createdAt));
    const numbers = new Map(saved.map((c, i) => [c.id, c.versionNumber ?? i + 1]));
    const byId = new Map(commits.map((c) => [c.id, c]));
    return commits
        .filter((c) => !c.isAutoSave)
        .map((c) => ({
            ...c,
            number: numbers.get(c.id) ?? null,
            branchName: c.workspaceBranch ? (c.sourceName ?? 'branch') : 'main',
            working: c.isMutableHead,
            unsaved: c.isMutableHead && differs(c, byId)
        }))
        .sort(
            (a, b) =>
                Number(b.id === stage.headCommitId) - Number(a.id === stage.headCommitId) ||
                Number(b.updatedAt ?? b.createdAt) - Number(a.updatedAt ?? a.createdAt)
        );
}

/**
 * A format's published version, found among that format's own versions: a project's version can contain different snapshots for each format.
 */
export function publishedVersion(
    stage: Pick<ProjectStage, 'headCommitId' | 'publishedCommitId'>,
    commits: Commit[] | undefined
): Version | undefined {
    if (!stage.publishedCommitId || !commits) return undefined;
    return versionsOf(commits, stage).find((v) => v.id === stage.publishedCommitId);
}

/**
 * "Version 7 (release 3)" for a published version: the release number is stored on the server
 * when the version is first published, one sequence per format (decisions 41, 92). A version
 * published before numbers were stored and not yet backfilled shows its version name only.
 */
export function releaseName(
    v: Pick<Version, 'number' | 'working' | 'branchName' | 'releaseNumber'>
) {
    return v.releaseNumber ? versionName(v) + ' (release ' + v.releaseNumber + ')' : versionName(v);
}

/** Why a snapshot saved before versions held the slides and the code can't be published. */
export const unversioned = (name: string) =>
    name +
    ' was saved before Studio kept the slides and the code together, so it can’t be published. Save version saves the current slides and code as a version you can publish.';

/**
 * Why a version can't be published: it was saved before versions existed, or its code or slides
 * didn't build (VER-12). Null when it can.
 */
export function buildRefusal(
    v: Pick<Version, 'build' | 'code' | 'number' | 'working' | 'branchName'>
) {
    if (v.code === undefined || v.build?.status === 'historical')
        return {
            title: versionName(v) + ' can’t be published',
            body: unversioned(versionName(v))
        };
    if (v.build?.status !== 'failed') return null;
    return {
        title: versionName(v) + ' didn’t build',
        body:
            v.build.error +
            ' It can’t be published. Publish an earlier version, or fix the code and save a new version.'
    };
}

/** "Version 7", or "Shared draft" for a working copy (D8). */
export function versionName(v: Pick<Version, 'number' | 'working' | 'branchName'>) {
    if (v.number) return 'Version ' + v.number;
    return v.branchName === 'main' ? 'Shared draft' : 'Shared draft on ' + v.branchName;
}

/**
 * What Publish… offers for a format: its saved versions not published now, newest first. A
 * version holds the slides and the code together (VER-01), so the current slides are published
 * by saving them as a version first.
 */
export function publishChoices(
    versions: Version[],
    stage: Pick<ProjectStage, 'publishedCommitId'>
) {
    return versions.filter((v) => !v.working && v.id !== stage.publishedCommitId);
}

/**
 * Overview's recent activity (flow review 17): saved versions and working copies with edits not
 * yet saved, newest first, each by the person's name. A working copy that matches its last saved
 * version is not news: the save is.
 */
export function recentActivity(versions: Version[], limit = 5) {
    return versions
        .filter((v) => !v.working || v.unsaved)
        .sort((a, b) => Number(b.updatedAt ?? b.createdAt) - Number(a.updatedAt ?? a.createdAt))
        .slice(0, limit)
        .map((v) => ({
            id: v.id,
            who: v.authorName || 'Someone',
            what: v.working
                ? 'edited the slides (not saved as a version yet)'
                : 'saved ' + versionName(v).toLowerCase(),
            at: v.updatedAt ?? v.createdAt
        }));
}

/** Only a snapshot reachable through proven parents counts, including a merge's second parent. */
export function includesRelease(
    commits: Commit[],
    head: string | null | undefined,
    release: string
) {
    const row = commits.find((c) => c.id === head);
    const tip = row?.isMutableHead ? row.parentId : row?.id;
    if (!tip) return null;
    const split = divergence(commits, tip, release);
    return split.known ? split.ahead === 0 : null;
}

/** Never preselect another experiment's work, or a rollback, on behalf of a publisher. */
export function publishSelection(
    candidates: Version[],
    branch: string | undefined,
    chosen: string | undefined,
    current?: Version
) {
    if (chosen) return candidates.find((v) => v.id === chosen);
    return candidates
        .filter(
            (v) =>
                (v.workspaceBranch ?? '') === (branch ?? '') &&
                !buildRefusal(v) &&
                !v.sourceArchived &&
                (!current?.number || (v.number ?? 0) > current.number)
        )
        .sort((a, b) => (b.number ?? 0) - (a.number ?? 0))[0];
}
