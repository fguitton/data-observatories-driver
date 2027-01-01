import { afterAll, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import sharp from 'sharp';

import { classifyMediaError } from '../mediaFailure';
import { checkImage, checkTranscode } from './mediaIntegrity';

const dir = await mkdtemp(join(tmpdir(), 'media-integrity-'));
afterAll(async () => {
    // libvips can retain open fixture handles on Windows after decoding.
    if (process.platform === 'win32') {
        const { memory, files, items } = sharp.cache();
        sharp.cache(false);
        sharp.cache({ memory: memory.max, files: files.max, items: items.max });
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

const picture = sharp({
    create: { width: 320, height: 240, channels: 3, background: '#3a6' }
}).composite([
    {
        input: await sharp({
            create: { width: 120, height: 90, channels: 3, background: '#c33' }
        })
            .png()
            .toBuffer(),
        left: 40,
        top: 30
    }
]);

/** The reason checkImage gives for a file, or 'ok'. */
async function reason(name: string, bytes: Buffer) {
    const path = join(dir, name);
    await writeFile(path, bytes);
    try {
        await checkImage(path);
        return 'ok';
    } catch (error) {
        return classifyMediaError((error as Error).message);
    }
}
const cut = (bytes: Buffer) => bytes.subarray(0, Math.floor(bytes.length * 0.6));

test('complete images pass; images cut short are truncated (AUT-55)', async () => {
    for (const format of ['png', 'jpeg', 'webp'] as const) {
        const bytes = await picture.clone().toFormat(format).toBuffer();
        expect([format, await reason('whole.' + format, bytes)]).toEqual([format, 'ok']);
        expect([format, await reason('cut.' + format, cut(bytes))]).toEqual([format, 'truncated']);
    }
});

test('a WebP that declares more bytes than arrived says how many', async () => {
    const bytes = await picture.clone().webp().toBuffer();
    const path = join(dir, 'short.webp');
    await writeFile(path, cut(bytes));
    const message = await checkImage(path).then(
        () => 'accepted',
        (error: Error) => error.message
    );
    expect(message).toBe(
        `media-failure:truncated: expected ${bytes.length} bytes, got ${cut(bytes).length}`
    );
});

test('damaged and foreign files are refused with their own reasons', async () => {
    const png = await picture.clone().png().toBuffer();
    const damaged = Buffer.from(png);
    damaged.fill(0x5a, 60, png.length - 40);
    expect(await reason('damaged.png', damaged)).toBe('corrupt');
    expect(await reason('text.png', Buffer.from('not an image, just text'))).toBe('unsupported');
});

test('a transcode shorter than its source, or reading a partial file, is truncated', () => {
    const code = (input: Parameters<typeof checkTranscode>[0]) => {
        try {
            checkTranscode(input);
            return 'ok';
        } catch (error) {
            return classifyMediaError((error as Error).message);
        }
    };
    // The e2e fixture: 0.6 s declared, 0.6 s encoded.
    expect(code({ declared: 0.6, encoded: 0.6, log: '' })).toBe('ok');
    // Frame-rate conversion moves the end slightly.
    expect(code({ declared: 120, encoded: 115.5, log: '' })).toBe('ok');
    // Sources that declare no length are not compared.
    expect(code({ declared: null, encoded: 1.5, log: '' })).toBe('ok');
    // A fast-start MP4 cut to 60 %: FFmpeg exits 0 with 1.5 s of 4 s.
    expect(code({ declared: 4, encoded: 1.5, log: '' })).toBe('truncated');
    expect(
        code({
            declared: null,
            encoded: 1.5,
            log: '[in#0/mov,mp4 @ 0x1] stream 0, offset 0x1e6d: partial file'
        })
    ).toBe('truncated');
});
