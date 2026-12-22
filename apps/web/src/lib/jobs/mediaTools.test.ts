import { afterAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { toolsCheck } from './mediaTools';

const dir = mkdtempSync(join(tmpdir(), 'vizzy-media-tools-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const tool = (name: string) => {
    writeFileSync(join(dir, name), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, name), 0o755);
};

test('video tools wait until FFmpeg and FFprobe both run', async () => {
    const ready = toolsCheck([join(dir, 'ffmpeg'), join(dir, 'ffprobe')]);
    expect(await ready()).toBe(false);
    tool('ffmpeg');
    // A missing tool is not checked again before the recheck interval.
    expect(await ready()).toBe(false);
    expect(await ready(true)).toBe(false);
    tool('ffprobe');
    expect(await ready(true)).toBe(true);
    // Once both run, the answer is kept until a fresh check.
    rmSync(join(dir, 'ffprobe'));
    expect(await ready()).toBe(true);
    expect(await ready(true)).toBe(false);
});
