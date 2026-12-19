/** What the file picker offers where only media is taken (shared media). */
export const MEDIA_ACCEPT = 'image/*,.svg,video/*,.woff2';

type Picked = Pick<File, 'name' | 'type'>;

function isWoff2File(file: Picked) {
    return (
        file.type === 'font/woff2' ||
        file.type === 'application/font-woff2' ||
        file.name.toLowerCase().endsWith('.woff2')
    );
}

function isSvgFile(file: Picked) {
    return file.type === 'image/svg+xml' || file.name.toLowerCase().endsWith('.svg');
}

/**
 * Upload has one path for every file (flow review 15): images, videos, SVG and WOFF2 fonts are
 * media, prepared for the display; any other file is data for the project's code.
 */
export function isMediaFile(file: Picked) {
    return (
        file.type.startsWith('image/') ||
        file.type.startsWith('video/') ||
        isSvgFile(file) ||
        isWoff2File(file)
    );
}
