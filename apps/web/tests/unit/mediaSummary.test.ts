import { expect, test } from 'bun:test';

import { mediaSummary } from '../../src/lib/mediaSummary';

const file = (name: string, size: number, extra: object = {}) => ({
    name,
    size,
    projectId: 'p',
    ...extra
});

// Flow reviews 28 and 29: the header's count and size describe the same files, and a new
// project's Media starts empty rather than holding the facility's shared files.
test('Media lists and sums the project’s own files, and only counts shared ones', () => {
    const summary = mediaSummary(
        [
            file('flow-test.png', 300 * 1024),
            file('notes.csv', 45 * 1024),
            file('Inter.woff2', 20 * 1024),
            file('wave.webm', 900 * 1024, { public: true, projectId: 'other' }),
            file('logo.png', 4 * 1024, { public: true })
        ],
        'p'
    );
    expect(summary.listed.map((f) => f.name)).toEqual([
        'flow-test.png',
        'notes.csv',
        'Inter.woff2'
    ]);
    expect(summary.files).toBe(2);
    expect(summary.fonts).toBe(1);
    expect(summary.bytes).toBe(365 * 1024);
    expect(summary.shared).toBe(2);
    const fresh = mediaSummary([file('wave.webm', 1, { public: true })], 'p');
    expect(fresh.listed).toEqual([]);
    expect(fresh.shared).toBe(1);
});
