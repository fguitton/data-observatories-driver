import { expect, test } from 'bun:test';

import {
    MediaIntegrityError,
    classifyMediaError,
    mediaFailureBody,
    mediaFailureText,
    refusedUploadCode,
    uploadRefusal
} from './mediaFailure';

test('real tool errors classify into the reasons people read (AUT-54)', () => {
    const cases: [string, string][] = [
        // FFmpeg and ffprobe on a video cut short before its index.
        ['FFmpeg transcode failed (source=/x/a_raw.mp4): [mov] moov atom not found', 'truncated'],
        // Sharp on cut JPEG and PNG files, and on a file that is no image at all.
        ['VipsJpeg: premature end of JPEG image', 'truncated'],
        ['vipspng: libpng read error', 'corrupt'],
        ['Input file contains unsupported image format', 'unsupported'],
        ['[MediaWorker] FFmpeg unavailable at ffmpeg: spawn ffmpeg ENOENT', 'tool-unavailable'],
        ['Video source file not found: /data/tmp/a_raw.mov', 'source-missing'],
        ['[MediaWorker] FFmpeg process timed out after 600000ms', 'timeout'],
        ['Media job lease lost', 'worker-interrupted'],
        ['Invalid encoded video duration', 'corrupt'],
        ['something nobody anticipated', 'unknown']
    ];
    for (const [error, code] of cases)
        expect([error, classifyMediaError(error)]).toEqual([error, code]);
    expect(classifyMediaError(undefined)).toBe('unknown');
});

test('a check that knows the cause records it in the job error, ahead of any signature', () => {
    // The detail mentions a timeout, but the check already established truncation.
    const error = new MediaIntegrityError('truncated', 'stream ended at 1.5 s of 4 s (timeout)');
    expect(classifyMediaError(error.message)).toBe('truncated');
});

test('an upload is refused only when it can never work, and says why', () => {
    expect(refusedUploadCode(422, mediaFailureBody('unsupported'))).toBe('unsupported');
    // The upload service answers 413 over the size limit, with its own text.
    expect(refusedUploadCode(413, 'Maximum size exceeded')).toBe('too-large');
    expect(mediaFailureText('too-large').title).toBe('The file is too large');
    expect(refusedUploadCode(500, 'Internal server error')).toBeNull();
    expect(refusedUploadCode(undefined, undefined)).toBeNull();
    // The sheet and the phone page read the same refusal from the upload client's error.
    const tus = (status: number, body: string) => ({
        originalResponse: { getStatus: () => status, getBody: () => body }
    });
    expect(uploadRefusal(tus(413, ''))).toBe('too-large');
    expect(uploadRefusal(tus(422, mediaFailureBody('unsupported')))).toBe('unsupported');
    expect(uploadRefusal(new Error('network'))).toBeNull();
    expect(uploadRefusal(null)).toBeNull();
});

test('every reason says what happened, that nothing else is affected, and what to do', () => {
    const text = mediaFailureText('truncated');
    expect(text.title).toBe('The file is truncated');
    expect(text.body).toBe(
        'Nothing else is affected. It ends before all of its data. Upload the full file.'
    );
    expect(mediaFailureText('unknown').body).toContain('Try again.');
});
