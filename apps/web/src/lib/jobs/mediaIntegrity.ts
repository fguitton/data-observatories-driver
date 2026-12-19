import { open } from 'node:fs/promises';

import sharp from 'sharp';

import { MediaIntegrityError, classifyMediaError } from '../mediaFailure';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Integrity of an uploaded image before it is prepared (AUT-55). Formats that say how long they
 * are, or how they end, are checked for truncation first; every image is then decoded in full,
 * so a file cut short or damaged fails with its reason instead of a partial picture.
 */
export async function checkImage(path: string) {
    const file = await open(path, 'r');
    try {
        const { size } = await file.stat();
        const head = Buffer.alloc(Math.min(size, 16));
        await file.read(head, 0, head.length, 0);
        if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') {
            const declared = head.readUInt32LE(4) + 8;
            if (size < declared)
                throw new MediaIntegrityError(
                    'truncated',
                    `expected ${declared} bytes, got ${size}`
                );
        }
        if (head.subarray(0, 8).equals(PNG)) {
            const tail = Buffer.alloc(Math.min(size, 1024));
            await file.read(tail, 0, tail.length, size - tail.length);
            if (!tail.includes('IEND', 0, 'latin1'))
                throw new MediaIntegrityError('truncated', `no end marker in ${size} bytes`);
        }
    } finally {
        await file.close();
    }
    try {
        await sharp(path, { failOn: 'truncated' }).stats();
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = classifyMediaError(message);
        throw new MediaIntegrityError(code === 'unknown' ? 'corrupt' : code, message);
    }
}

/**
 * Integrity of a transcoded video (AUT-55): FFmpeg can finish on a cut-short input, so its
 * report and the length the source declares are compared with what was encoded.
 */
export function checkTranscode(input: { declared: number | null; encoded: number; log: string }) {
    if (/partial file/i.test(input.log))
        throw new MediaIntegrityError('truncated', 'the input ended early');
    const { declared, encoded } = input;
    if (declared && declared > 0 && encoded < declared - Math.max(1, declared * 0.05))
        throw new MediaIntegrityError(
            'truncated',
            `plays ${encoded.toFixed(1)} s of ${declared.toFixed(1)} s`
        );
}
