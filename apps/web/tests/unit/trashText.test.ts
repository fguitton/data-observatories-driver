import { expect, test } from 'bun:test';

import { emptiedText } from '../../src/components/operations/trash';

// PLT-62: after emptying Trash, the operator reads what went and what stayed, and why.
test('emptying Trash says what was deleted and what stays', () => {
    expect(emptiedText({ deleted: 3, inUse: 0, unchecked: 0 })).toBe('3 files deleted for good.');
    expect(emptiedText({ deleted: 1, inUse: 2, unchecked: 1 })).toBe(
        '1 file deleted for good. 2 files still used by a release or slide stay in Trash. 1 file that couldn’t be checked stays in Trash.'
    );
    expect(emptiedText({ deleted: 0, inUse: 1, unchecked: 0 })).toBe(
        'Nothing deleted for good. 1 file still used by a release or slide stays in Trash.'
    );
});
