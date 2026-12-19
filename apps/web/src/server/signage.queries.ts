import { queryOptions } from '@tanstack/react-query';

import {
    $getSignageRuntimeStatus,
    $getSignageSlideshow,
    $listSignageLoopPlacement,
    $listSignageSlideshows,
    $listSignageSources,
    $listSignageTakeovers,
    $resolveSignageEntries
} from './signage.fns';

export const signageSlideshowsQueryOptions = () =>
    queryOptions({
        queryKey: ['signage', 'slideshows'],
        queryFn: () => $listSignageSlideshows()
    });

export const signageSlideshowQueryOptions = (id: string) =>
    queryOptions({
        queryKey: ['signage', 'slideshows', id],
        queryFn: () => $getSignageSlideshow({ data: { id } })
    });

export const signageEntryStatusQueryOptions = (id: string) =>
    queryOptions({
        queryKey: ['signage', 'slideshows', id, 'entry-status'],
        queryFn: () => $resolveSignageEntries({ data: { id } })
    });

/** Where a loop is set to play and which other loops share those displays (GAL-65). */
export const signageLoopPlacementQueryOptions = (id: string) =>
    queryOptions({
        queryKey: ['signage', 'slideshows', id, 'placement'],
        queryFn: () => $listSignageLoopPlacement({ data: { id } })
    });

export const signageRuntimeStatusQueryOptions = (id: string) =>
    queryOptions({
        queryKey: ['signage', 'slideshows', id, 'runtime'],
        queryFn: () => $getSignageRuntimeStatus({ data: { id } }),
        refetchInterval: 2_000
    });

export const signageSourcesQueryOptions = (layout: {
    columns: number;
    rows: number;
    screenWidth: number;
    screenHeight: number;
}) =>
    queryOptions({
        queryKey: ['signage', 'sources', layout],
        queryFn: () => $listSignageSources({ data: { layout } })
    });

/** Signage takeovers waiting for an operator; refreshed so expiries leave the queue. */
export const signageTakeoversQueryOptions = () =>
    queryOptions({
        queryKey: ['signage', 'takeovers'],
        queryFn: () => $listSignageTakeovers(),
        refetchInterval: 5_000
    });
