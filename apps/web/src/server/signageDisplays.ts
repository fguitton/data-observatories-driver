import '@tanstack/react-start/server-only';
import { playingAt } from '~/lib/signageSchedule';
import { dbCol } from '~/server/collections';

/**
 * Whether a display is a signage display: a loop that is on has a time scheduled there (GAL-64).
 * Operators manage it at every hour, as when it had one loop all day.
 */
export async function hasSignageSchedule(wallId: string) {
    return (await dbCol.signageSlideshows.findEnabledOnWall(wallId)).length > 0;
}

/** The loop whose scheduled time covers now on a display, or null when nothing is scheduled. */
export async function loopPlayingOn(wallId: string, at = Date.now()) {
    const loops = await dbCol.signageSlideshows.findEnabledOnWall(wallId);
    const playing = playingAt(loops, wallId, at);
    return loops.find((loop) => loop.id === playing?.loopId) ?? null;
}
