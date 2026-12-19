import { isFontAsset } from './mediaUtils';

type File = {
    public?: boolean | null;
    projectId: string;
    size: number;
    name: string;
    mimeType?: string | null;
};

/**
 * What a project's Media page lists: its own files, so the header's count and size and the folder
 * counts all describe the same files. Shared media from Operations is not the project's; it stays
 * available in the editor's Media panel and is only counted here, to say so.
 */
export function mediaSummary<T extends File>(all: readonly T[], projectId: string) {
    const listed = all.filter((file) => !file.public && file.projectId === projectId);
    const fonts = listed.filter((file) => isFontAsset(file)).length;
    return {
        listed,
        files: listed.length - fonts,
        fonts,
        bytes: listed.reduce((n, file) => n + (file.size || 0), 0),
        shared: all.length - listed.length
    };
}
