import type { StageLayout } from '@repo/db/schema';
import sharp, { type OverlayOptions } from 'sharp';

/** Downsample each tile immediately. Never materialise a wall-sized RGBA canvas. */
export async function compose(
    layout: StageLayout,
    render: (col: number, row: number) => Promise<Buffer>,
    slots = 2
) {
    const { columns, rows, screenWidth, screenHeight } = layout;
    if (
        ![columns, rows, screenWidth, screenHeight].every(
            (v) => Number.isSafeInteger(v) && v > 0
        ) ||
        columns * rows > 256 ||
        screenWidth * screenHeight > 16777216 ||
        Math.max(screenWidth, screenHeight) > 8192
    )
        throw Error('Unsupported capture geometry');
    const scale = Math.min(1, 4096 / (columns * screenWidth), 2160 / (rows * screenHeight));
    const w = Math.round(columns * screenWidth * scale),
        h = Math.round(rows * screenHeight * scale);
    if (w < columns || h < rows) throw Error('Unsupported capture aspect ratio');
    const x = (i: number) => Math.round((w * i) / columns),
        y = (j: number) => Math.round((h * j) / rows);
    const pieces: OverlayOptions[] = [];
    let next = 0,
        failed: unknown;
    async function drain() {
        while (!failed && next < columns * rows) {
            const i = next++,
                col = i % columns,
                row = Math.floor(i / columns),
                left = x(col),
                top = y(row);
            try {
                const input = await sharp(await render(col, row))
                    .resize(x(col + 1) - left, y(row + 1) - top, { fit: 'fill' })
                    .png()
                    .toBuffer();
                pieces.push({ input, left, top });
            } catch (error) {
                failed = error;
            }
        }
    }
    await Promise.all(Array.from({ length: slots === 1 ? 1 : 2 }, drain));
    if (failed) throw failed;
    const image = await sharp({ create: { width: w, height: h, channels: 3, background: '#000' } })
        .composite(pieces)
        .webp({ quality: 90 })
        .toBuffer();
    const thumbnail = await sharp(image)
        .resize({ width: 640, height: 480, fit: 'inside', withoutEnlargement: true })
        .webp()
        .toBuffer();
    return { image, thumbnail, width: w, height: h };
}
