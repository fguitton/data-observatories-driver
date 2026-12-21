import { logAuditSuccess } from '~/server/audit';
import { collections, dbCol } from '~/server/collections';

import { WorkspaceError } from './store';

type Wall = Awaited<ReturnType<typeof dbCol.walls.find>>[number];

type Commit = NonNullable<Awaited<ReturnType<typeof dbCol.commits.findById>>>;
const inOrder = (commit: Commit) => [...commit.content.slides].sort((a, b) => a.order - b.order);

/** The release a Gallery presentation shows, and the newer one its format has published since. */
async function earlierRelease(projectId: string, wall: Wall) {
    if (wall.boundSource !== 'gallery' || wall.boundProjectId !== projectId) return null;
    const project = await dbCol.projects.findById(projectId);
    const shown = wall.boundCommitId ? await dbCol.commits.findById(wall.boundCommitId) : null;
    const stage = project?.stages.find((s) => s.id === shown?.stageId && !s.archivedAt);
    if (
        !project ||
        project.deletedAt ||
        !shown ||
        !stage?.publishedCommitId ||
        stage.publishedCommitId === wall.boundCommitId
    )
        return null;
    const next = await dbCol.commits.findById(stage.publishedCommitId);
    const first = next && inOrder(next)[0];
    if (!next || !first) return null;
    return {
        wallId: wall.wallId,
        name: wall.name || wall.wallId,
        stage: stage.id,
        revision: wall.bindingRevision ?? 0,
        from: shown.releaseNumber ?? null,
        to: next.releaseNumber ?? null,
        commit: stage.publishedCommitId,
        firstSlide: first.id,
        slide:
            Math.max(
                0,
                inOrder(shown).findIndex((s) => s.id === wall.boundSlideId)
            ) + 1,
        slides: shown.content.slides.length
    };
}

/**
 * Displays presenting an earlier release of the project: a Gallery session keeps its release until
 * it ends, or until someone relaunches it now (GAL-60). No presenter is named (decision 37).
 */
export async function earlierReleases(projectId: string) {
    const walls = await dbCol.walls.find({ boundProjectId: projectId, boundSource: 'gallery' });
    const found = await Promise.all(walls.map((wall) => earlierRelease(projectId, wall)));
    return found.filter((wall) => wall !== null).map(({ firstSlide: _first, ...wall }) => wall);
}

/**
 * Relaunch now (GAL-60): restart a Gallery presentation at slide 1 on its newer release, as a new
 * launch. It goes the way of every route to a busy display (GAL-47, decision 5): the room is asked
 * while its Gallery is there, and nothing changes while the room cannot be reached.
 */
export async function relaunchWall(
    projectId: string,
    input: { wall: string; revision: number; commit: string },
    requester: { email: string; signal?: AbortSignal }
) {
    const stored = await dbCol.walls.findByWallId(input.wall);
    const target = stored && (await earlierRelease(projectId, stored));
    if (!target || target.revision !== input.revision)
        throw new WorkspaceError('Someone else changed what this display shows. Try again.', 409);
    if (target.commit !== input.commit)
        throw new WorkspaceError('A newer release was published meanwhile. Try again.', 409);
    const { performLiveBind, isWallTargetedBySignage } = await import('../bus/bus.binding');
    const { requiresRoomApproval } = await import('../bus/bus.approval');
    const takeover = await import('../bus/bus.takeover');
    const relaunch = () =>
        performLiveBind(
            target.wallId,
            projectId,
            target.commit,
            target.firstSlide,
            'gallery',
            false,
            target.revision,
            requester.email,
            'relaunch'
        );
    const recorded = async () => {
        await logAuditSuccess({
            action: 'WALL_RELAUNCHED',
            actorId: 'user:' + requester.email.toLowerCase(),
            projectId,
            resourceType: 'wall',
            resourceId: target.wallId,
            changes: { cause: 'relaunch', from: target.from, to: target.to }
        });
        return { relaunched: true };
    };
    const approval = requiresRoomApproval(
        {
            signage: await isWallTargetedBySignage(target.wallId),
            holder: 'gallery',
            ownedByRequester: false,
            otherGalleries: takeover.roomPresence(target.wallId)
        },
        'studio'
    );
    if (approval.route === 'unreachable')
        throw new WorkspaceError('Cannot reach the room’s Gallery. Try again in a moment.', 409);
    if (approval.route === 'direct') {
        if (!(await relaunch()).ok)
            throw new WorkspaceError(
                'Someone else changed what this display shows. Try again.',
                409
            );
        return recorded();
    }
    if (approval.route !== 'approve-in-room')
        throw new WorkspaceError('A signage loop plays on this display. Nothing changed.', 409);
    // Room devices see the requester's name, never their email (GAL-40, GAL-45).
    const name = (
        await collections.users.findOne({ email: requester.email }, { projection: { name: 1 } })
    )?.name?.trim();
    const answer = await takeover.askTheRoomAndWait(
        {
            requestId: crypto.randomUUID(),
            revision: target.revision,
            requesterEmail: requester.email,
            wallId: target.wallId,
            projectId,
            commitId: target.commit,
            slideId: target.firstSlide,
            source: 'gallery',
            relaunch: { from: target.from, to: target.to },
            grant: relaunch
        },
        name && !name.includes('@') ? name : null,
        requester.signal
    );
    if (!answer.allow) throw new WorkspaceError(takeover.roomRefusal(answer.reason), 409);
    return recorded();
}
