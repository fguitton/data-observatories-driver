import { useMutation, useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { toast } from 'sonner';

import {
    $createMediaFolder,
    $moveMediaFolder,
    $moveMediaToFolder,
    $removeMediaFolder
} from '~/server/mediaFolders.fns';
import { mediaFoldersQueryOptions } from '~/server/mediaFolders.queries';

import { folderLabel } from './MediaFolders';

/**
 * Folders of one library (a project id, or PUBLIC_ASSET_PROJECT_ID for shared media) and what
 * changes them. `assets` is the query key of the library's uploads, refreshed after a change.
 */
export function useMediaFolders(library: string, assets: QueryKey) {
    const client = useQueryClient();
    const { data: folders = [] } = useQuery(mediaFoldersQueryOptions(library));
    const refresh = () =>
        Promise.all([
            client.invalidateQueries({ queryKey: mediaFoldersQueryOptions(library).queryKey }),
            client.invalidateQueries({ queryKey: assets })
        ]);
    const failed = (e: Error) => toast.error(e.message);
    const create = useMutation({
        mutationFn: (path: string) => $createMediaFolder({ data: { library, path } }),
        onSuccess: refresh,
        onError: failed
    });
    const move = useMutation({
        mutationFn: (data: { from: string; to: string }) =>
            $moveMediaFolder({ data: { library, ...data } }),
        onSuccess: refresh,
        onError: failed
    });
    const remove = useMutation({
        mutationFn: (path: string) => $removeMediaFolder({ data: { library, path } }),
        onSuccess: refresh,
        onError: failed
    });
    const moveItems = useMutation({
        mutationFn: (data: { ids: string[]; folder: string }) =>
            $moveMediaToFolder({ data: { library, ...data } }),
        onSuccess: async (_, { ids, folder }) => {
            await refresh();
            toast.success(
                (ids.length === 1 ? '1 file' : ids.length + ' files') +
                    ' moved to ' +
                    folderLabel(folder)
            );
        },
        onError: failed
    });
    return { folders, create, move, remove, moveItems };
}

export type MediaFolders = ReturnType<typeof useMediaFolders>;
