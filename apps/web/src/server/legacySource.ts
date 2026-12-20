import { execFile } from 'node:child_process';
import { dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';

import type { AssetDocument } from '@repo/db/documents';
import sharp from 'sharp';

import { checkImage, checkTranscode } from '../lib/jobs/mediaIntegrity';

export async function inspectVideo(path: string, duration?: number) {
    const probe =
        process.env.FFPROBE_PATH ||
        (process.env.FFMPEG_PATH ? join(dirname(process.env.FFMPEG_PATH), 'ffprobe') : 'ffprobe');
    const { stdout, stderr } = await promisify(execFile)(
        probe,
        [
            '-v',
            'error',
            '-select_streams',
            'v:0',
            '-count_packets',
            '-show_entries',
            'stream=width,height,nb_read_packets:format=duration',
            '-of',
            'json',
            path
        ],
        { timeout: 600000, windowsHide: true }
    );
    const { streams, format } = JSON.parse(stdout);
    const stream = streams?.[0],
        encoded = Number(format?.duration);
    if (
        stderr.trim() ||
        !stream?.width ||
        !stream.height ||
        !(Number(stream.nb_read_packets) > 0) ||
        !Number.isFinite(encoded) ||
        encoded <= 0
    )
        throw Error('Invalid or incomplete video stream');
    checkTranscode({ declared: duration ?? null, encoded, log: stderr });
}

export async function checkSource(
    path: string,
    asset: Pick<AssetDocument, 'size' | 'mimeType' | 'duration' | 'deepZoom'>
) {
    const file = Bun.file(path),
        ext = extname(path).toLowerCase();
    // Asynchronous uploads can retain the input size rather than the MP4 size.
    if (ext === '.mp4') return inspectVideo(path, asset.duration);
    if (asset.size != null && asset.size > 0 && file.size !== asset.size)
        throw Error('Original size differs from library');
    if (ext === '.woff2') {
        const head = Buffer.from(await file.slice(0, 48).arrayBuffer());
        if (
            head.length !== 48 ||
            head.toString('ascii', 0, 4) !== 'wOF2' ||
            head.readUInt32BE(8) !== file.size ||
            !head.readUInt16BE(12)
        )
            throw Error('Invalid WOFF2 font');
        return;
    }
    if (asset.deepZoom) {
        const { width, height } = asset.deepZoom;
        const image = sharp(path, {
            limitInputPixels: width * height,
            failOn: 'truncated',
            sequentialRead: true
        });
        const info = await image.metadata();
        const dimensions = info.autoOrient ?? info;
        if (dimensions.width !== width || dimensions.height !== height)
            throw Error('Deep Zoom dimensions differ from library');
        await image.resize(1, 1).toBuffer();
    } else if (
        asset.mimeType?.startsWith('image/') ||
        /\.(png|jpe?g|webp|gif|avif|tiff?|bmp|svg)$/i.test(ext)
    )
        await checkImage(path);
}
