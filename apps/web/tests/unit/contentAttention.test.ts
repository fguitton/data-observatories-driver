import { expect, test } from 'bun:test';

import { contentAttention } from '../../src/components/operations/contentAttention';
import { groupCounts } from '../../src/components/operations/nav';

test('Content lists failed media and Trash only when there is some, with since when (OPS-13)', () => {
    expect(contentAttention(undefined)).toEqual([]);
    const none = { failedMedia: { count: 0, since: null }, trash: { count: 0, since: null } };
    expect(contentAttention(none)).toEqual([]);
    const items = contentAttention({
        failedMedia: { count: 3, since: 100 },
        trash: { count: 1, since: 200 }
    });
    expect(items).toEqual([
        {
            id: 'media:failed',
            group: 'content',
            level: 'warn',
            title: '3 files failed to process',
            body: 'They can’t be shown until processing is retried or the files are replaced.',
            since: { text: 'The oldest failed', at: 100 },
            to: { to: '/admin/processing' },
            action: 'Review'
        },
        {
            id: 'trash',
            group: 'content',
            level: 'info',
            title: '1 file in Trash',
            body: 'Removed media stays in Trash until someone empties it. Check nothing there is still needed, then empty it.',
            since: { text: 'The oldest was removed', at: 200 },
            to: { to: '/admin/trash' },
            action: 'Review'
        }
    ]);
});

test('each Operations group counts only its own items on the rail (OPS-72)', () => {
    const item = (
        group: 'facility' | 'content' | 'execution' | undefined,
        level: 'error' | 'warn' | 'info'
    ) => ({
        id: String(Math.random()),
        title: '',
        body: '',
        level,
        ...(group ? { group } : {})
    });
    expect(
        groupCounts([
            item(undefined, 'warn'),
            item('facility', 'info'),
            item('content', 'warn'),
            item('content', 'info'),
            item('execution', 'error')
        ])
    ).toEqual({
        facility: { count: 2, errors: 0 },
        content: { count: 2, errors: 0 },
        execution: { count: 1, errors: 1 }
    });
});
