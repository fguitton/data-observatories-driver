import '@tanstack/react-start/server-only';
import { playingAt } from '~/lib/signageSchedule';
import { dbCol } from '~/server/collections';

/**
 * Whether a loop that is on has any time scheduled on a display (GAL-64), now or later: such a
 * display cannot be deleted. Between its times it is an ordinary display (decision 112).
 */
export async function hasSignageSchedule(wallId: string) {
    return (await dbCol.signageSlideshows.findEnabledOnWall(wallId)).length > 0;
}

/**
 * The loop whose scheduled time covers now on a display, or null when nothing is scheduled: then
 * the display runs no signage loop, so Studio and the Gallery take it with no operator's approval
 * (decision 112). A presentation started then keeps the display past the loop's start, and the
 * loop starts when it ends.
 */
export async function loopPlayingOn(wallId: string, at = Date.now()) {
    const loops = await dbCol.signageSlideshows.findEnabledOnWall(wallId);
    const playing = playingAt(loops, wallId, at);
    return loops.find((loop) => loop.id === playing?.loopId) ?? null;
}
