import { expect, test } from 'bun:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import sharp from 'sharp';

import { assetReader } from '~/lib/assetStorage';
import { generateVariants } from '~/lib/serverAssetUtils';

import { indexUpload } from './library';

test('an image whose WebP copies pass one megabyte is indexed with their sizes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vizzy-library-index-'));
    try {
        const width = 2400,
            height = 1600;
        const noise = Buffer.alloc(width * height * 3);
        for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24;
        await sharp(noise, { raw: { width, height, channels: 3 } })
            .png()
            .toFile(join(dir, 'photo.png'));
        const sizes = await generateVariants(join(dir, 'photo.png'), 'photo', dir);
        expect((await stat(join(dir, 'photo_' + width + '.webp'))).size).toBeGreaterThan(
            1024 * 1024
        );
        const snapshot = await indexUpload(
            {
                id: 'photo',
                projectId: 'project',
                name: 'Photo',
                createdBy: 'test',
                createdAt: 0,
                url: 'photo.png',
                size: (await stat(join(dir, 'photo.png'))).size,
                mimeType: 'image/png',
                sizes,
                _version: 2
            } as Parameters<typeof indexUpload>[0],
            assetReader(dir, null)
        );
        expect(snapshot.variants.map((v) => [v.info.width, v.info.height])).toEqual(
            sizes.map((w) => [w, Math.round((w * height) / width)])
        );
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
