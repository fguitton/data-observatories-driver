import type { CommitsCollection, VersionsCollection } from '@repo/db/collections';
import { ObjectId, type ClientSession } from 'mongodb';

import type { Project } from './mergeIntoMain';
import { experimentStart, firstSlideContent } from './saveVersion';
import { type Head, WorkspaceError } from './store';

/** Called inside the Git ref transaction. Read persisted slides at the same point in
 * time. Never flush remote editors or replace their in-flight Yjs documents here. */
export async function pairPush(
    db: { commits: CommitsCollection; versions: VersionsCollection },
    project: Project,
    head: Head,
    session: ClientSession
) {
    const push = head.lastPush;
    if (
        !push ||
        !head.commit ||
        push.commit !== head.commit ||
        head.dirty ||
        head.gitHidden ||
        head.origin?.pending ||
        push.slides
    )
        return;
    const branch = head._id.slice(project.id.length + 1);
    const projectId = new ObjectId(project.id);
    const stages = project.stages.filter((s) => !s.archivedAt).map((s) => ({ ...s }));
    if (!stages.length) return;
    const copies = [];
    for (const stage of stages) {
        if (!branch)
            stage.headCommitId = (
                await db.commits.ensureMainHead(
                    project.id,
                    stage.id,
                    stage.headCommitId ?? null,
                    push.by,
                    stage.headCommitId ? undefined : firstSlideContent(),
                    session
                )
            ).id;
        const existing = await db.commits.find(
            {
                projectId,
                stageId: stage.id,
                isMutableHead: true,
                ...(branch
                    ? { workspaceBranch: branch }
                    : { _id: new ObjectId(stage.headCommitId!), workspaceBranch: null })
            },
            { session, limit: 2 }
        );
        if (existing.length > 1 || (!branch && !existing.length))
            throw new WorkspaceError('Review the working copies before pushing.', 409);
        const row =
            existing[0] ??
            (await db.commits.insert(
                {
                    projectId: project.id,
                    workspaceBranch: branch,
                    stageId: stage.id,
                    authorEmail: push.by,
                    message: 'HEAD',
                    isAutoSave: false,
                    isMutableHead: true,
                    ...experimentStart()
                },
                session
            ));
        if (row.parentId) {
            const [parent] = await db.commits.find(
                {
                    _id: new ObjectId(row.parentId),
                    projectId,
                    stageId: stage.id,
                    isMutableHead: { $ne: true },
                    isAutoSave: { $ne: true }
                },
                {
                    session,
                    projection: { _id: 1, versionId: 1, sourceNotRecorded: 1, projectId: 1 }
                }
            );
            if (!parent)
                throw new WorkspaceError(
                    'The previous snapshot is missing. Check the version history.',
                    409
                );
            // Require the same explicit source decision as Studio on legacy snapshots.
            if (
                (!parent.versionId || parent.sourceNotRecorded) &&
                !(head.origin?.snapshot === parent.id && head.origin.pinnedSource)
            )
                return;
        }
        copies.push({
            head: row.id,
            stageId: stage.id,
            revision: row.contentRevision ?? 0,
            parentId: row.parentId ?? null,
            content: row.content
        });
    }
    if (!(await db.commits.workingSetMatches(session, project.id, stages, branch, copies, true)))
        throw new WorkspaceError('Formats changed. Fetch and retry the push.', 409);
    const id = new ObjectId().toHexString();
    const message = 'Git push · ' + head.commit.slice(0, 10);
    const snapshots = [];
    for (const copy of copies) {
        const commitId = await db.commits.stageHeadSnapshot(session, copy.head, copy.revision, {
            projectId: project.id,
            stageId: copy.stageId,
            ...(branch ? { workspaceBranch: branch } : {}),
            parentId: copy.parentId,
            authorEmail: push.by,
            message,
            content: copy.content,
            isAutoSave: false,
            isMutableHead: false,
            versionId: id
        });
        snapshots.push({ stageId: copy.stageId, commitId });
    }
    const configuration = await db.versions.configuration(project.id, branch, session);
    await db.versions.stage(session, id, {
        projectId: project.id,
        branch,
        kind: 'push',
        git: true,
        message,
        authorEmail: push.by,
        snapshots,
        sourceCommit: head.commit,
        configuration,
        build: { status: 'pending' }
    });
    return { id, branch, head, configuration, slides: copies.map((c) => c.content) };
}
