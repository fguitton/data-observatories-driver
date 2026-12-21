import type { VersionBuild } from '@repo/db/documents';

import type { discover } from './workspace';
export type SourceBranch = {
    key: string;
    name: string;
    commit: string;
    dirty: boolean;
    archived: boolean;
    mayManage?: boolean;
    startedFrom?: number;
    reopenedFrom?: number;
    needsBase?: boolean;
    creator?: string;
    archiveReview?: number;
    archiveReason?: 'manual' | 'merged' | 'idle';
    archiveTime?: number;
    archivedBy?: string;
    description?: string;
    versioned?: boolean;
    settingsChanged?: boolean;
};
export type Tree = {
    versioned?: boolean;
    settingsChanged?: boolean;
    lastPush?: {
        by: string;
        commit: string;
        version: number;
        slides?: {
            from: string;
            merged: boolean;
            conflicts: number;
            archived: boolean;
            reason?: string;
        };
    };
    refName?: string;
    namedRef?: boolean;
    gitHidden?: boolean;
    version: number;
    commit: string;
    dirty: boolean;
    files: { path: string; hash: string; size: number; revision?: string }[];
    entries: ReturnType<typeof discover>;
};
/** What *Save version* answers (VER-07): the version, its number in the format on screen. */
export type SavedVersion = {
    id: string;
    number: number | null;
    /** Whether the version made a Git commit of the code. */
    git: boolean;
    build: VersionBuild;
    /** The code after the save, when it made a commit. */
    tree: Tree | null;
};
export function workspaceUrl(id: string) {
    const [project, branch] = id.split(':');
    return '/api/projects/' + project + '/workspace/' + (branch ? 'branches/' + branch + '/' : '');
}
export async function workspace<T>(
    id: string,
    route: string,
    method = 'GET',
    body?: unknown
): Promise<T> {
    const response = await fetch(workspaceUrl(id) + route, {
        method,
        headers: { 'x-vizzy-workspace': '1', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store'
    });
    const data = await response.json();
    if (!response.ok)
        throw Object.assign(Error(data.error ?? 'Workspace unavailable'), {
            status: response.status,
            sourceDecision: data.sourceDecision,
            shared: data.shared,
            review: typeof data.review === 'string' ? data.review : undefined,
            conflicts: Array.isArray(data.conflicts)
                ? (data.conflicts as { key: string; what: string }[])
                : undefined
        });
    return data;
}

/**
 * Renames, archives or restores a branch against the tree version the person loaded, so a change
 * someone made since then conflicts instead of being overwritten.
 */
export function changeBranchRef(
    id: string,
    loaded: Pick<Tree, 'version'> | undefined,
    change: { name: string; description?: string } | { hidden: boolean }
) {
    if (!loaded)
        return Promise.reject(Error('This experiment hasn’t loaded yet. Try again in a moment.'));
    return workspace<Tree>(id, 'branch-ref', 'PUT', { version: loaded.version, ...change });
}
