import type { ContentSignals } from '~/server/attention';

import { files } from './trash';
import type { AttentionItem } from './wallAttention';

/** Shown under Needs attention and on the rail's Content item when Content could not be checked. */
export const CONTENT_FAILED = 'Could not check processing and Trash';

/**
 * Content's part of Needs attention (OPS-13), from what Vizzy holds: media whose processing
 * failed, in projects and shared media, and removed media waiting in Trash to be emptied by hand
 * (decision 31). Each says since when.
 */
export function contentAttention(signals: ContentSignals | undefined): AttentionItem[] {
    const items: AttentionItem[] = [];
    const failed = signals?.failedMedia;
    if (failed?.count)
        items.push({
            id: 'media:failed',
            group: 'content',
            level: 'warn',
            title: `${files(failed.count)} failed to process`,
            body: `${failed.count === 1 ? 'It can’t' : 'They can’t'} be shown until processing is retried or the ${failed.count === 1 ? 'file is' : 'files are'} replaced.`,
            ...(failed.since ? { since: { text: 'The oldest failed', at: failed.since } } : {}),
            to: { to: '/admin/processing' },
            action: 'Review'
        });
    const trash = signals?.trash;
    if (trash?.count)
        items.push({
            id: 'trash',
            group: 'content',
            level: 'info',
            title: `${files(trash.count)} in Trash`,
            body: 'Removed media stays in Trash until someone empties it. Check nothing there is still needed, then empty it.',
            ...(trash.since ? { since: { text: 'The oldest was removed', at: trash.since } } : {}),
            to: { to: '/admin/trash' },
            action: 'Review'
        });
    return items;
}
