import { authQueryOptions } from '@repo/auth/tanstack/queries';
import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';
import { toast } from 'sonner';

import { placeAssetInEditor } from '~/lib/editorMediaPlacement';
import { canEditIn } from '~/lib/projectRole';
import { projectQueryOptions } from '~/server/projects.queries';

import { AssetLibrary, type AssetLibraryAsset } from './AssetLibrary';

/**
 * The editor's Media tab (decision 65): click a file to place it in the middle of the view, drag
 * it onto the slide to place it there, upload here or from a phone, and remove a file to Trash.
 * The project's owners and editors also find its Trash here.
 */
export function AssetLibraryPanel({ projectId }: { projectId: string }) {
    const addAssetAsLayer = useCallback(
        async (asset: AssetLibraryAsset) => {
            try {
                await placeAssetInEditor({
                    assetId: asset.id,
                    projectId,
                    origin: 'editor:asset_library'
                });
            } catch (error) {
                if (error instanceof Error && error.name === 'AbortError') return;
                toast.error(
                    error instanceof Error ? error.message : 'Couldn’t add this file to the slide.'
                );
            }
        },
        [projectId]
    );

    // Removing a file moves it to Trash and leaves it on slides, so Undo loses nothing (AUT-61).
    const { data: user } = useQuery(authQueryOptions());
    const { data: project } = useQuery(projectQueryOptions(projectId));
    const canEdit = !!project && canEditIn(project, user);

    return <AssetLibrary projectId={projectId} onSelectAsset={addAssetAsLayer} trash={canEdit} />;
}
