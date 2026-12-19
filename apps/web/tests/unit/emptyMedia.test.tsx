import { describe, expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { MediaLayout, NoMedia } from '../../src/components/media/MediaLayout';
import type { MediaFolders } from '../../src/components/media/useMediaFolders';

const manager = {
    folders: [],
    create: { isPending: false },
    move: { isPending: false },
    remove: { isPending: false }
} as unknown as MediaFolders;

const emptyPage = (editor: boolean) =>
    renderToStaticMarkup(
        <MediaLayout
            folders={{
                manager,
                current: null,
                onChange: () => {},
                manage: editor,
                trash: editor ? { open: false, onOpen: () => {} } : undefined
            }}
        >
            <NoMedia upload={<button type="button">Upload</button>} />
        </MediaLayout>
    );

const folders = (html: string) => html.match(/<nav aria-label="Folders"[^>]*>(.*?)<\/nav>/s)?.[1];

describe('A project Media page with no files', () => {
    test('keeps the Folders with Trash for an editor, the empty message beside them', () => {
        const html = emptyPage(true);
        expect(folders(html)).toContain('>Trash<');
        expect(html.indexOf('Upload images, video, data or fonts')).toBeGreaterThan(
            html.indexOf('</nav>')
        );
    });

    test('keeps the Folders without Trash for a viewer', () => {
        const html = emptyPage(false);
        expect(folders(html)).toContain('All media');
        expect(folders(html)).not.toContain('Trash');
        expect(html).toContain('Upload images, video, data or fonts');
    });
});
