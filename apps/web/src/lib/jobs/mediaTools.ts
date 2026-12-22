import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';

/** The FFmpeg and FFprobe commands video processing runs, from FFMPEG_PATH and FFPROBE_PATH. */
export const FFMPEG_COMMAND = process.env.FFMPEG_PATH || 'ffmpeg';
export const FFPROBE_COMMAND =
    process.env.FFPROBE_PATH ||
    (process.env.FFMPEG_PATH ? join(dirname(FFMPEG_COMMAND), 'ffprobe') : 'ffprobe');
export const VIDEO_TOOLS_RECHECK_MS = 30_000;

function runs(command: string) {
    return new Promise<boolean>((resolve) => {
        const proc = spawn(command, ['-version'], { stdio: 'ignore' });
        proc.on('error', () => resolve(false));
        proc.on('close', (code) => resolve(code === 0));
    });
}

/**
 * Whether every command runs. Video jobs wait in the queue, without spending attempts, until FFmpeg
 * and FFprobe do. A missing tool is checked again after VIDEO_TOOLS_RECHECK_MS, or at once with fresh.
 */
export function toolsCheck(commands: string[]) {
    let state = { ready: false, checked: 0 };
    return async (fresh = false) => {
        if (!fresh && (state.ready || Date.now() - state.checked < VIDEO_TOOLS_RECHECK_MS))
            return state.ready;
        let ready = true;
        for (const command of commands) ready &&= await runs(command);
        if (ready !== state.ready || !state.checked)
            console[ready ? 'log' : 'warn'](
                ready
                    ? `[MediaWorker] ${commands.join(' and ')} found. Processing videos.`
                    : `[MediaWorker] ${commands.join(' or ')} does not run. Videos wait in the queue until each is installed.`
            );
        state = { ready, checked: Date.now() };
        return ready;
    };
}

export const videoToolsReady = toolsCheck([FFMPEG_COMMAND, FFPROBE_COMMAND]);
