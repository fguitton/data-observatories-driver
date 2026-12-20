import { expect, test } from 'bun:test';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { localLegacyMedia } from './legacyMedia';

test('local adoption keeps the source, never replaces conflicting bytes and dry runs create nothing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'legacy-video-'));
    try {
        const input = { name: 'clip_raw.mov', video: true };
        const source = join(root, input.name),
            dest = join(root, '.video-inputs', input.name);
        const stage = localLegacyMedia(root, root);
        expect(await stage(input, true)).toBe(false);
        await writeFile(source, 'first');
        expect(await stage({ ...input, name: '../clip_raw.mov' }, true)).toBe(false);
        expect(await stage(input, false)).toBe(true);
        expect(await Bun.file(dest).exists()).toBe(false);
        const pool = await stage(input, true);
        expect(pool).toMatch(/^media:/);
        expect(await stage(input, true)).toBe(pool);
        expect(await readFile(source, 'utf8')).toBe('first');
        await writeFile(source, 'other');
        expect(await stage(input, true)).toBe(false);
        expect(await readFile(dest, 'utf8')).toBe('first');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
