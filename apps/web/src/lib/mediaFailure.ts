import { mediaFailureCodes, type MediaFailure, type MediaFailureCode } from '@repo/db/schema';

export type { MediaFailure, MediaFailureCode };

const prefix = 'media-failure:';

/**
 * A failure whose cause a check already knows. Its message carries the code, so the job's stored
 * error classifies without guessing; the detail after it stays in the job and the server log.
 */
export class MediaIntegrityError extends Error {
    constructor(
        readonly code: MediaFailureCode,
        detail: string
    ) {
        super(prefix + code + ': ' + detail);
    }
}

/** The code a failed upload's response body carries when the upload is refused. */
export const mediaFailureBody = (code: MediaFailureCode) => prefix + code;

// Ordered: the first match wins. Tool and child-process output can contain local paths, so
// only the code leaves the server.
const signatures: [RegExp, MediaFailureCode][] = [
    [
        /moov atom not found|partial file|premature end|truncat|unexpected end of (?:file|input)|Incomplete media input/i,
        'truncated'
    ],
    [/FFmpeg unavailable|spawn \S+ ENOENT/i, 'tool-unavailable'],
    [/ENOENT|source file not found|no such file|NoSuchKey|Image unavailable/i, 'source-missing'],
    [/timed out|timeout/i, 'timeout'],
    [/lease|heartbeat|interrupted|SIGTERM|SIGKILL|shut ?down/i, 'worker-interrupted'],
    [
        /unsupported image format|decoder .*not found|not supported|unsupported codec|unknown (?:encoder|decoder)/i,
        'unsupported'
    ],
    [/pixel limit|too large|exceeds/i, 'too-large'],
    [
        /corrupt|invalid data|read error|bad seek|Invalid NAL|decod|Invalid encoded video duration/i,
        'corrupt'
    ]
];

/** The one classifier for media processing errors (AUT-54), for assets and the Processing page. */
export function classifyMediaError(error: string | null | undefined): MediaFailureCode {
    const text = error ?? '';
    if (text.startsWith(prefix)) {
        const code = text.slice(prefix.length).split(':')[0];
        if ((mediaFailureCodes as readonly string[]).includes(code))
            return code as MediaFailureCode;
    }
    for (const [pattern, code] of signatures) if (pattern.test(text)) return code;
    return 'unknown';
}

/** A failure code a response header names, or unknown. */
export const failureCode = (value: string | null | undefined): MediaFailureCode =>
    (mediaFailureCodes as readonly string[]).includes(value ?? '')
        ? (value as MediaFailureCode)
        : 'unknown';

/**
 * Why the server refused an upload that can never work, from its status and body, or null when
 * the response names no such reason. Over the size limit, the upload service answers 413.
 */
export function refusedUploadCode(
    status: number | null | undefined,
    body: string | null | undefined
): MediaFailureCode | null {
    if (status === 413) return 'too-large';
    return body?.startsWith(prefix) ? classifyMediaError(body) : null;
}

/** Why an upload client's error says the server refused the file, or null (Uppy's tus error). */
export function uploadRefusal(error: unknown): MediaFailureCode | null {
    const response = (
        error as { originalResponse?: { getStatus?: () => number; getBody?: () => string } } | null
    )?.originalResponse;
    return refusedUploadCode(response?.getStatus?.(), response?.getBody?.());
}

/**
 * What a person reads (content guidelines, Errors): what happened, that nothing else is affected,
 * and what to do next.
 */
const texts: Record<
    MediaFailureCode,
    { title: string; about: string; next: string; retry: boolean }
> = {
    truncated: {
        title: 'The file is truncated',
        about: 'is truncated',
        next: 'It ends before all of its data. Upload the full file.',
        retry: false
    },
    corrupt: {
        title: 'The file is corrupt or incomplete',
        about: 'is corrupt or incomplete',
        next: 'Check that it opens on your computer, then upload it again.',
        retry: false
    },
    unsupported: {
        title: 'This file type isn’t supported',
        about: 'isn’t a supported file type',
        next: 'Save it as a JPEG, PNG or WebP image, or an MP4 video, and upload it again.',
        retry: false
    },
    'too-large': {
        title: 'The file is too large',
        about: 'is too large',
        next: 'Upload a smaller version.',
        retry: false
    },
    timeout: {
        title: 'Preparing the file took too long',
        about: 'took too long to prepare',
        next: 'Try again. If it fails again, upload a shorter or smaller version.',
        retry: true
    },
    'worker-interrupted': {
        title: 'Preparing the file was interrupted',
        about: 'was interrupted while being prepared',
        next: 'Try again.',
        retry: true
    },
    'source-missing': {
        title: 'The uploaded file is missing',
        about: 'is missing',
        next: 'Upload it again.',
        retry: false
    },
    'tool-unavailable': {
        title: 'Media can’t be prepared right now',
        about: 'can’t be prepared right now',
        next: 'Try again later. If it fails again, ask an operator.',
        retry: true
    },
    unknown: {
        title: 'The file couldn’t be prepared',
        about: 'couldn’t be prepared',
        next: 'Try again. If it fails again, ask an operator.',
        retry: true
    }
};

export function mediaFailureText(code: MediaFailureCode) {
    const text = texts[code] ?? texts.unknown;
    return {
        title: text.title,
        body: 'Nothing else is affected. ' + text.next,
        /** Follows the file's name: "argo.nc is truncated". */
        about: text.about
    };
}

/** Whether processing the same file again can help. */
export const retryHelps = (code: MediaFailureCode) => (texts[code] ?? texts.unknown).retry;
