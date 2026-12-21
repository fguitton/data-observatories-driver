import { roomTransition } from '@repo/db/collections';
import { stageLayoutsEqual } from '@repo/db/schema';

import { checkPrograms } from '~/lib/releaseChecks';
import { dbCol, collections } from '~/server/collections';

import { getCluster } from '../cluster/access';
import { buildRevision } from './build';
import { codeAt } from './git';
import type { MergeDeps } from './mergeIntoMain';
import { builtVersion, validatePinned, recordedSettings } from './review';
import { WorkspaceError, type Repository } from './store';

async function refresh(wall: string) {
    getCluster()?.relay({ kind: 'binding', wallId: wall });
    await (await import('../bus/bus.binding')).refreshBinding(wall);
}
/** End a try-out: the display gets back what it showed, if that is still published (AUT-47). */
async function restore(wallId: string, token: string) {
    const wall = await dbCol.walls.findByWallId(wallId);
    if (!wall?.programPreview || wall.programPreview.id !== token) return;
    const { releaseBinding } = await import('../bus/bus.binding');
    await releaseBinding(wallId, wall.bindingRevision ?? 0, true, 'expired');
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
    deps: MergeDeps,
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
    const { source, configuration } = await builtVersion(deps, repo, target);
    const pinned = await collections.workspace.releases.findOne({ _id: commit, project: repo.id });
    if (pinned) {
        if (
            pinned.artifact !== artifact ||
            pinned.source !== source ||
            pinned.stage !== target.stageId
        )
            throw new WorkspaceError('The published release changed. Review again.', 409);
        await validatePinned(repo.id, target.content, pinned);
    } else {
        const build = await buildRevision(
            repo,
            await codeAt(repo, source),
            recordedSettings(configuration)
        );
        if (build.hash !== artifact || build.commit !== source)
            throw new WorkspaceError('The code changed. Review again.', 409);
        checkPrograms(target.content, build.programs);
    }
    const id = crypto.randomUUID();
    let until = 0;
    /** Show the try-out, keeping what the room was watching to give back afterwards. */
    const show = async () => {
        const current = await available();
        const previous = (await import('../bus/bus.binding')).replacedBinding(current);
        until = Date.now() + 300000;
        if (
            !(await dbCol.walls.changeBinding(
                wallId,
                input.revision,
                {
                    projectId: repo.id,
                    commitId: commit,
                    slideId: slide,
                    source: 'live',
                    launchId: id,
                    previous,
                    programPreview: { artifact, id, until }
                },
                undefined,
                roomTransition(
                    current,
                    {
                        projectId: repo.id,
                        commitId: commit,
                        slideId: slide,
                        launchId: id,
                        source: 'live'
                    },
                    'preview'
                )
            ))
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
    if (!answer.allow) throw new WorkspaceError(takeover.roomRefusal(answer.reason), 409);
    return { token: id, until };
}
