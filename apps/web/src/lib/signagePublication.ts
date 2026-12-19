import type { SignageSlideEntry } from '@repo/db/documents';

type Entry = Pick<
    SignageSlideEntry,
    'id' | 'projectId' | 'slideId' | 'displayDurationMs' | 'gapDurationMs'
>;
const entryKey = (e: Entry) =>
    [e.id, e.projectId, e.slideId, e.displayDurationMs ?? '', e.gapDurationMs ?? ''].join('\0');

/** Whether two lists play the same slides, in the same order, for the same times. */
export const sameEntries = (left: readonly Entry[], right: readonly Entry[]) =>
    left.length === right.length && left.every((e, i) => entryKey(e) === entryKey(right[i]!));

/**
 * Where the owner's draft stands (GAL-63): the displays play the published loop; Publish loop
 * sends the draft to Operations, who approve it.
 */
export function publication(loop: {
    entries: readonly Entry[];
    draft: readonly Entry[];
    review: { entries: readonly Entry[] } | null;
}): 'draft' | 'waiting' | 'published' {
    // Nothing to publish yet: an empty loop is never sent to Operations.
    if (!loop.draft.length) return 'draft';
    if (loop.review) return sameEntries(loop.draft, loop.review.entries) ? 'waiting' : 'draft';
    return sameEntries(loop.draft, loop.entries) ? 'published' : 'draft';
}
