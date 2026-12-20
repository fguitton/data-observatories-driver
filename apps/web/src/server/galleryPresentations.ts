import { logAuditSuccess } from '~/server/audit';
import { dbCol } from '~/server/collections';

/**
 * Displays presenting a project that the Gallery started (`boundSource: 'gallery'`), of one
 * format or of any. Studio's live presentations and signage loops are not the Gallery's.
 */
export async function galleryPresentations(projectId: string, stageId?: string) {
    const walls = await dbCol.walls.find({ boundProjectId: projectId, boundSource: 'gallery' });
    if (stageId === undefined) return walls;
    const stages = await Promise.all(
        walls.map(async (wall) =>
            wall.boundCommitId ? (await dbCol.commits.findById(wall.boundCommitId))?.stageId : null
        )
    );
    return walls.filter((_, i) => stages[i] === stageId);
}

/**
 * Unpublishing a format, or archiving its project, closes it in the Gallery (decision 121): a
 * presentation of it that the Gallery started on a display ends, as the Gallery's End ends it,
 * and a signage loop takes its display back. Each release is fenced by the binding it read, so a
 * display someone changed meanwhile keeps its new presentation. Activity records each one.
 */
export async function endGalleryPresentations(input: {
    projectId: string;
    stageId?: string;
    actorId: string;
    cause: 'unpublished' | 'archived';
}) {
    const { releaseBinding, galleryPresenters } = await import('./bus/bus.binding');
    let ended = 0;
    for (const wall of await galleryPresentations(input.projectId, input.stageId)) {
        if (!(await releaseBinding(wall.wallId, wall.bindingRevision ?? 0))) continue;
        galleryPresenters.delete(wall.wallId);
        ended++;
        await logAuditSuccess({
            action: 'WALL_PRESENTATION_STOPPED',
            actorId: input.actorId,
            projectId: input.projectId,
            resourceType: 'wall',
            resourceId: wall.wallId,
            changes: {
                cause: input.cause,
                source: 'gallery',
                roomAsked: false,
                commitId: wall.boundCommitId ?? null
            }
        });
    }
    // The signage planner takes back displays whose Gallery presentation ended.
    if (ended) process.__SIGNAGE_CONFIG_CHANGED__?.();
    return ended;
}
