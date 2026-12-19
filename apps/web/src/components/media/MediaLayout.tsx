import { UploadSimpleIcon } from '@phosphor-icons/react';
import { EmptyState } from '@repo/ui/components/feedback';
import type { ComponentProps, ReactNode } from 'react';

import { FolderList } from './MediaFolders';

/**
 * A project's Media page body: its Folders on the side, with Trash for owners and editors, and
 * what is shown beside them. The Folders stay in place whether or not the project has files, so
 * Trash is always found in the same spot.
 */
export function MediaLayout({
    folders,
    children
}: {
    folders: ComponentProps<typeof FolderList>;
    children: ReactNode;
}) {
    return (
        <div className="mt-8 grid grid-cols-[13rem_minmax(0,1fr)] gap-8 max-md:grid-cols-1 max-md:gap-4">
            <nav aria-label="Folders" className="max-md:max-h-64 max-md:overflow-y-auto">
                <FolderList {...folders} />
            </nav>
            {children}
        </div>
    );
}

/** What a project with no files shows beside its Folders. */
export function NoMedia({ upload }: { upload: ReactNode }) {
    return (
        <EmptyState
            icon={UploadSimpleIcon}
            title="Upload images, video, data or fonts"
            body="Large images are prepared so people can zoom in on the display, and videos are prepared to play smoothly. Fonts appear in the editor’s font list."
            action={upload}
        />
    );
}
