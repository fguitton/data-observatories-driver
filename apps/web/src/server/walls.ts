import '@tanstack/react-start/server-only';
import { clusterWallCount, givenBack } from '~/server/bus/bus.binding';
import { dbCol } from '~/server/collections';
import { loopPlayingOn } from '~/server/signageDisplays';

type Wall = Awaited<ReturnType<typeof dbCol.walls.find>>[number];

/**
 * What a live display shows once its author stops (AUT-47): the Gallery presentation the live
 * session gives back, the signage loop that resumes, or nothing.
 */
async function returnsTo(wall: Wall) {
    if (wall.boundSource !== 'live') return null;
    const back = await givenBack(wall);
    if (back)
        return {
            kind: 'presentation' as const,
            projectName: back.projectName,
            releaseNumber: back.releaseNumber,
            slideNumber: back.slideNumber
        };
    const loop = await loopPlayingOn(wall.wallId);
    return loop ? { kind: 'loop' as const, name: loop.name } : null;
}

export async function listWalls() {
    const walls = await dbCol.walls.find({}, { sort: { lastSeen: -1 } });
    return Promise.all(
        walls.map(async (wall) => ({
            ...wall,
            connectedNodes: clusterWallCount(wall.wallId),
            returnsTo: await returnsTo(wall)
        }))
    );
}
