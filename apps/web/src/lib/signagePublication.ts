import type { SignageLoopContent, SignageSlideEntry } from '@repo/db/documents';
import { stageLayoutsEqual } from '@repo/db/schema';

type Entry = Pick<
    SignageSlideEntry,
    'id' | 'projectId' | 'slideId' | 'displayDurationMs' | 'gapDurationMs'
>;
type Content = Pick<
    SignageLoopContent,
    'layout' | 'defaultDisplayDurationMs' | 'defaultGapDurationMs' | 'gapMode'
> & {
    entries: readonly Entry[];
};
const entryKey = (e: Entry) =>
    [e.id, e.projectId, e.slideId, e.displayDurationMs ?? '', e.gapDurationMs ?? ''].join('\0');

/** Whether two loops play the same slides at the same size, in order, for the same times and pauses. */
export const sameContent = (left: Content, right: Content) =>
    stageLayoutsEqual(left.layout, right.layout) &&
    left.defaultDisplayDurationMs === right.defaultDisplayDurationMs &&
    left.defaultGapDurationMs === right.defaultGapDurationMs &&
    left.gapMode === right.gapMode &&
    left.entries.length === right.entries.length &&
    left.entries.every((e, i) => entryKey(e) === entryKey(right.entries[i]!));

/**
 * Where the owner's draft stands (GAL-63): the displays play the published loop; Publish loop
 * sends the draft to Operations, who approve it.
 */
export function publication(loop: {
    /** What plays. */
    live: Content;
    draft: Content;
    review: { content: Content } | null;
}): 'draft' | 'waiting' | 'published' {
    // Nothing to publish yet: an empty loop is never sent to Operations.
    if (!loop.draft.entries.length) return 'draft';
    if (loop.review) return sameContent(loop.draft, loop.review.content) ? 'waiting' : 'draft';
    return sameContent(loop.draft, loop.live) ? 'published' : 'draft';
}
