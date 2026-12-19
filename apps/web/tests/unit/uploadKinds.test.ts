import { expect, test } from 'bun:test';

import { isMediaFile } from '../../src/lib/uploadKinds';

// Flow review 15: one Upload path; the file's type decides whether it is media or data.
test('the type decides whether an upload is media or data', () => {
    const file = (name: string, type: string) => ({ name, type });
    expect(isMediaFile(file('a.png', 'image/png'))).toBe(true);
    expect(isMediaFile(file('a.mp4', 'video/mp4'))).toBe(true);
    expect(isMediaFile(file('a.svg', ''))).toBe(true);
    expect(isMediaFile(file('A.WOFF2', ''))).toBe(true);
    expect(isMediaFile(file('tides.csv', 'text/csv'))).toBe(false);
    expect(isMediaFile(file('model.bin', 'application/octet-stream'))).toBe(false);
});
