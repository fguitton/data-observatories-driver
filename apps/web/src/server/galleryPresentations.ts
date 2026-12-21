import { db } from '@repo/db';
import { roomTransition } from '@repo/db/collections';
import { ObjectId, type ClientSession } from 'mongodb';

import { logAudit } from '~/server/audit';
import { dbCol } from '~/server/collections';

export function galleryTransaction<T>(work: (session: ClientSession) => Promise<T>) {
    return db.client.withSession((session) =>
        session.withTransaction(work, {
            writeConcern: { w: 'majority' },
            readConcern: { level: 'snapshot' }
        })
    );
}

/** Only Gallery sessions of the withdrawn format. Leave Studio and signage alone. */
export async function galleryPresentations(
    projectId: string,
    stageId?: string,
    session?: ClientSession
) {
    const walls = await dbCol.walls.find(
        { boundProjectId: projectId, boundSource: 'gallery' },
        { session }
    );
    if (stageId === undefined || !walls.length) return walls;
    const ids = walls.flatMap((w) =>
        w.boundCommitId && ObjectId.isValid(w.boundCommitId) ? [new ObjectId(w.boundCommitId)] : []
    );
    const snapshots = await dbCol.commits.find(
        { _id: { $in: ids }, projectId: new ObjectId(projectId), stageId },
        { session, projection: { _id: 1, projectId: 1, stageId: 1 } }
    );
    const matching = new Set(snapshots.map((s) => s.id));
    return walls.filter((w) => w.boundCommitId && matching.has(w.boundCommitId));
}

/** Commit the pointer, stopped bindings and their activity together. The transaction may retry. */
export async function endGalleryPresentations(
    input: {
        projectId: string;
        stageId?: string;
        actorId: string;
        cause: 'unpublished' | 'archived';
    },
    session: ClientSession
) {
    const ended: string[] = [];
    for (const wall of await galleryPresentations(input.projectId, input.stageId, session)) {
        if (
            !(await dbCol.walls.changeBinding(
                wall.wallId,
                wall.bindingRevision ?? 0,
                null,
                session,
                roomTransition(wall, null, 'withdrawal')
            ))
        )
            throw Error('The display changed. Review the withdrawal again.');
        ended.push(wall.wallId);
        await logAudit(
            {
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
            },
            session
        );
    }
    return ended;
}

/** Re-read committed bindings so a subsequent launch wins even if notifications arrive late. */
export async function notifyGalleryWithdrawal(ended: string[]) {
    if (!ended.length) return;
    process.__SIGNAGE_CONFIG_CHANGED__?.();
    const { refreshWithdrawnWall } = await import('./bus/bus.binding');
    await Promise.all(
        ended.map((wall) =>
            refreshWithdrawnWall(wall).catch((error) =>
                console.warn('[Gallery] Could not refresh withdrawn display', wall, error)
            )
        )
    );
}
