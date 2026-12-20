import type { SignageLoopContent, SignageSlideEntry } from '@repo/db/documents';
import { stageLayoutsEqual } from '@repo/db/schema';

import { sameSchedule } from './signageSchedule';

type Entry = Pick<
    SignageSlideEntry,
    'id' | 'projectId' | 'slideId' | 'displayDurationMs' | 'gapDurationMs'
>;
type Content = Pick<
    SignageLoopContent,
    'layout' | 'defaultDisplayDurationMs' | 'defaultGapDurationMs' | 'gapMode' | 'schedule'
> & {
    entries: readonly Entry[];
};
const entryKey = (e: Entry) =>
    [e.id, e.projectId, e.slideId, e.displayDurationMs ?? '', e.gapDurationMs ?? ''].join('\0');

/**
 * Whether two loops play the same slides at the same size, in order, for the same times and
 * pauses, at the same scheduled times on the same displays.
 */
export const sameContent = (left: Content, right: Content) =>
    stageLayoutsEqual(left.layout, right.layout) &&
    left.defaultDisplayDurationMs === right.defaultDisplayDurationMs &&
    left.defaultGapDurationMs === right.defaultGapDurationMs &&
    left.gapMode === right.gapMode &&
    left.entries.length === right.entries.length &&
    left.entries.every((e, i) => entryKey(e) === entryKey(right.entries[i]!)) &&
    sameSchedule(left.schedule, right.schedule);

/**
 * Where the owner's draft stands (GAL-63): the displays play the published loop; Publish loop
 * sends the draft to Operations, who approve it. A request made before what plays last changed is
 * out of date: Operations cannot approve it, and the owner asks again on top of the change.
 */
export function publication(loop: {
    /** What plays, and its version. */
    live: Content & { liveRevision: number };
    draft: Content;
    review: { content: Content; liveRevision: number } | null;
}): 'draft' | 'waiting' | 'outOfDate' | 'published' {
    // Nothing to publish yet: an empty loop is never sent to Operations.
    if (!loop.draft.entries.length) return 'draft';
    if (loop.review) {
        if (!sameContent(loop.draft, loop.review.content)) return 'draft';
        return loop.review.liveRevision === loop.live.liveRevision ? 'waiting' : 'outOfDate';
    }
    return sameContent(loop.draft, loop.live) ? 'published' : 'draft';
}
