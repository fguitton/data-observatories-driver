import { stageLayoutsEqual } from '@repo/db/schema';

import { checkPrograms } from '~/lib/releaseChecks';
import { dbCol, collections } from '~/server/collections';

import { getCluster } from '../cluster/access';
import { buildRevision } from './build';
import { validatePinned } from './review';
import { settings } from './settings';
import { WorkspaceError, type Repository, type Head } from './store';

async function refresh(wall: string) {
    getCluster()?.relay({ kind: 'binding', wallId: wall });
    await (await import('../bus/bus.binding')).refreshBinding(wall);
}
async function restore(wallId: string, token: string) {
    const wall = await dbCol.walls.findByWallId(wallId);
    if (!wall?.programPreview || wall.programPreview.id !== token) return;
    const previous = wall.programPreview.previous;
    let valid = false;
    if (previous) {
        const project = await dbCol.projects.findById(previous.projectId);
        valid =
            !!project &&
            !project.deletedAt &&
            project.stages.some((s) => !s.archivedAt && s.publishedCommitId === previous.commitId);
    }
    if (await dbCol.walls.changeBinding(wallId, wall.bindingRevision ?? 0, valid ? previous : null))
        await refresh(wallId);
}
export async function expirePreviews() {
    const expired = await dbCol.walls.find({
        boundSource: 'live',
        $or: [
            { 'programPreview.until': { $lte: Date.now() } },
            { 'programPreview.id': { $exists: true }, allowLivePreview: { $ne: true } }
        ]
    });
    for (const wall of expired)
        if (wall.programPreview) await restore(wall.wallId, wall.programPreview.id);
}
/**
 * Try a saved slide on a display for 5 minutes, then give back what it showed. A Gallery
 * presentation is the room's to give away: the room is asked first and the request waits for its
 * answer (GAL-47, decision 5); nothing replaces it unasked.
 */
export async function previewWall(
    repo: Repository,
    base: Head,
    input: {
        wall: string;
        revision: number;
        commit: string;
        artifact: string;
        slide: string;
        token?: string;
    },
    requester: { email: string; signal?: AbortSignal }
) {
    const { wall: wallId, commit, slide, artifact } = input;
    const wall = await dbCol.walls.findByWallId(wallId);
    if (!wall) throw new WorkspaceError('Unknown display');
    if (input.token) {
        if (wall.boundProjectId !== repo.id || wall.programPreview?.id !== input.token)
            throw new WorkspaceError('Preview has ended', 409);
        await restore(wallId, input.token);
        return { ended: true };
    }
    const project = await dbCol.projects.findById(repo.id);
    const target = await dbCol.commits.findById(commit);
    const stage = project?.stages.find((s) => s.id === target?.stageId);
    if (
        !stage ||
        project?.deletedAt ||
        stage.archivedAt ||
        !target ||
        target.projectId !== repo.id ||
        target.isMutableHead ||
        target.isAutoSave ||
        target.workspaceBranch !== repo.branch ||
        !target.content.slides.some((s) => s.id === slide)
    )
        throw new WorkspaceError('Select a saved slide');
    /** The display as it is now, or a refusal when it cannot take a try-out. */
    const available = async () => {
        const { isWallTargetedBySignage } = await import('../bus/bus.binding');
        const current = await dbCol.walls.findByWallId(wallId);
        if (
            !current?.allowLivePreview ||
            current.boundSource === 'live' ||
            current.boundSource === 'signage' ||
            current.programPreview ||
            (await isWallTargetedBySignage(wallId)) ||
            input.revision !== (current.bindingRevision ?? 0) ||
            (current.layoutTemplate && !stageLayoutsEqual(stage.layout, current.layoutTemplate))
        )
            throw new WorkspaceError('The display is unavailable or its size changed.', 409);
        return current;
    };
    await available();
    const pinned = await collections.workspace.releases.findOne({ _id: commit, project: repo.id });
    if (pinned) {
        if (pinned.artifact !== artifact)
            throw new WorkspaceError('The published release changed. Review again.', 409);
        await validatePinned(repo.id, target.content, pinned);
    } else {
        const build = await buildRevision(repo, base, await settings(repo));
        if (build.hash !== artifact || base.version !== (await repo.head()).version)
            throw new WorkspaceError('The code changed. Review again.', 409);
        checkPrograms(target.content, build.programs);
    }
    const id = crypto.randomUUID();
    let until = 0;
    /** Show the try-out, keeping what the room was watching to give back afterwards. */
    const show = async () => {
        const current = await available();
        const previous =
            current.boundSource === 'gallery' &&
            current.boundProjectId &&
            current.boundCommitId &&
            current.boundSlideId
                ? {
                      projectId: current.boundProjectId,
                      commitId: current.boundCommitId,
                      slideId: current.boundSlideId,
                      source: 'gallery' as const
                  }
                : null;
        until = Date.now() + 300000;
        if (
            !(await dbCol.walls.changeBinding(wallId, input.revision, {
                projectId: repo.id,
                commitId: commit,
                slideId: slide,
                source: 'live',
                launchId: id,
                programPreview: { artifact, id, until, previous }
            }))
        )
            throw new WorkspaceError(
                'Someone else changed what this display shows. Try again.',
                409
            );
        await refresh(wallId);
    };
    const current = await available();
    const { requiresRoomApproval } = await import('../bus/bus.approval');
    const takeover = await import('../bus/bus.takeover');
    const approval = requiresRoomApproval(
        {
            signage: false,
            holder: current.boundProjectId ? (current.boundSource ?? null) : null,
            ownedByRequester: false,
            otherGalleries: takeover.roomPresence(wallId)
        },
        'studio'
    );
    if (approval.route === 'unreachable')
        throw new WorkspaceError('Cannot reach the room’s Gallery. Try again in a moment.', 409);
    if (approval.route === 'direct') {
        await show();
        return { token: id, until };
    }
    if (approval.route !== 'approve-in-room')
        throw new WorkspaceError('The display is unavailable or its size changed.', 409);
    // Room devices see the requester's name, never their email (GAL-40, GAL-45).
    const name = (
        await collections.users.findOne({ email: requester.email }, { projection: { name: 1 } })
    )?.name?.trim();
    const answer = await takeover.askTheRoomAndWait(
        {
            requestId: id,
            revision: input.revision,
            requesterEmail: requester.email,
            wallId,
            projectId: repo.id,
            commitId: commit,
            slideId: slide,
            source: 'live',
            grant: () =>
                show().then(
                    () => ({ ok: true as const, resolvedSlideId: slide }),
                    () => ({ ok: false as const, error: 'stale_binding' as const })
                )
        },
        name && !name.includes('@') ? name : null,
        requester.signal
    );
    if (!answer.allow)
        throw new WorkspaceError(
            answer.reason === 'denied'
                ? 'The room kept the display. Nothing changed.'
                : answer.reason === 'timeout'
                  ? `Nobody in the room answered within ${takeover.BIND_OVERRIDE_TIMEOUT_MS / 1000} seconds. Nothing changed.`
                  : answer.reason === 'withdrawn'
                    ? 'A newer request for this display replaced yours. Nothing changed.'
                    : 'Someone else changed what this display shows. Try again.',
            409
        );
    return { token: id, until };
}
