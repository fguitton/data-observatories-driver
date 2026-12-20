import type { ImageDeepZoomLayer } from '@repo/db/schema';

import type { GSMessage, LayerWithEditorState } from './types';

type MediaLayer = Extract<LayerWithEditorState, { type: 'image' | 'video' }>;

/** The replacement file, as read for placement (`prepareMediaAsset`). */
export type ReplacementSource = {
    kind: 'image' | 'video';
    /** Stored file name, served under /api/assets/. */
    url: string;
    blurhash?: string;
    /** A video's poster. */
    previewUrl?: string;
    /** A video's length in seconds. */
    duration?: number;
    deepZoom?: ImageDeepZoomLayer;
    /** Server time now, where a playing video's new file starts from. */
    serverTime?: number;
};

/**
 * Replace… (decision 86): the layer shows another file and keeps everything else: its box,
 * rotation, filters, motion, order, visibility, name and id, and a video's loop and whether it
 * plays. A video's new file starts from its beginning: the old position means nothing in another
 * file. The new file fills the same box as the old one did. An image takes only an image, a
 * video only a video.
 */
export function replaceMediaSource<T extends MediaLayer>(layer: T, source: ReplacementSource): T {
    if (layer.type !== source.kind)
        throw new Error(
            layer.type === 'image'
                ? 'An image can only be replaced by another image.'
                : 'A video can only be replaced by another video.'
        );
    const url = '/api/assets/' + source.url.replace(/^\/api\/assets\//, '');
    if (layer.type === 'image') {
        const { deepZoom: _old, ...rest } = layer;
        return {
            ...rest,
            url,
            blurhash: source.blurhash ?? '',
            ...(source.deepZoom ? { deepZoom: source.deepZoom } : {})
        } as T;
    }
    const { stillImage: _still, ...rest } = layer;
    return {
        ...rest,
        url,
        blurhash: source.blurhash ?? '',
        duration: source.duration ?? 0,
        playback:
            layer.playback.status === 'playing'
                ? {
                      status: 'playing',
                      anchorMediaTime: 0,
                      anchorServerTime: source.serverTime ?? 0
                  }
                : { status: 'paused', anchorMediaTime: 0, anchorServerTime: 0 },
        ...(source.previewUrl ? { stillImage: source.previewUrl } : {})
    } as T;
}

/**
 * The playback commands that start a replaced video's new file from its beginning, playing or
 * paused as before. Play, pause and seek own the timeline: an `upsert_layer` never changes it.
 * They are not slide edits, so the replace stays one undo step.
 */
export function restartReplacedVideo(
    layer: Extract<MediaLayer, { type: 'video' }>,
    serverTime: number
): GSMessage[] {
    const seek: GSMessage = {
        type: 'video_seek',
        numericId: layer.numericId,
        mediaTime: 0,
        issuedAt: serverTime,
        playback: { status: 'paused', anchorMediaTime: 0, anchorServerTime: 0 }
    };
    return layer.playback.status === 'playing'
        ? [seek, { type: 'video_play', numericId: layer.numericId, issuedAt: serverTime }]
        : [seek];
}
