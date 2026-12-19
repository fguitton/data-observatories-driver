import type { EmptyTrashResult } from '~/server/trash';

export const files = (n: number) => n + (n === 1 ? ' file' : ' files');
const stay = (n: number) => (n === 1 ? ' stays' : ' stay');

/** What emptying Trash did: what was deleted for good, and what stays and why. */
export function emptiedText({ deleted, inUse, unchecked }: EmptyTrashResult) {
    return [
        (deleted ? files(deleted) : 'Nothing') + ' deleted for good.',
        inUse
            ? files(inUse) + ' still used by a release or slide' + stay(inUse) + ' in Trash.'
            : '',
        unchecked
            ? files(unchecked) + ' that couldn’t be checked' + stay(unchecked) + ' in Trash.'
            : ''
    ]
        .filter(Boolean)
        .join(' ');
}
