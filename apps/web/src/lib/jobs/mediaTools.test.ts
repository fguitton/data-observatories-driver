import { afterAll, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { toolsCheck } from './mediaTools';

const dir = mkdtempSync(join(tmpdir(), 'vizzy-media-tools-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const toolPath = (name: string) => join(dir, process.platform === 'win32' ? name + '.exe' : name);
const tool = (name: string) => {
    // Windows needs a native executable. Bun also accepts the tools' -version argument.
    if (process.platform === 'win32') return copyFileSync(process.execPath, toolPath(name));
    writeFileSync(toolPath(name), '#!/bin/sh\nexit 0\n');
    chmodSync(toolPath(name), 0o755);
};

test('video tools wait until FFmpeg and FFprobe both run', async () => {
    const ready = toolsCheck([toolPath('ffmpeg'), toolPath('ffprobe')]);
    expect(await ready()).toBe(false);
    tool('ffmpeg');
    // A missing tool is not checked again before the recheck interval.
    expect(await ready()).toBe(false);
    expect(await ready(true)).toBe(false);
    tool('ffprobe');
    expect(await ready(true)).toBe(true);
    // Once both run, the answer is kept until a fresh check.
    rmSync(toolPath('ffprobe'));
    expect(await ready()).toBe(true);
    expect(await ready(true)).toBe(false);
}, 30_000);
