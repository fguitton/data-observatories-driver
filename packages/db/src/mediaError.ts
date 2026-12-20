import { mediaFailureCodes, type MediaFailureCode } from './schema';
export const mediaErrorPrefix = 'media-failure:';
const prefix = mediaErrorPrefix;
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
