import { describe, expect, test } from 'bun:test';

import { ImageDeepZoomLayer } from '@repo/db/schema';

import { replaceMediaSource, restartReplacedVideo } from './mediaReplace';
import { LayerSchema, type LayerWithEditorState } from './types';

type Image = Extract<LayerWithEditorState, { type: 'image' }>;
type Video = Extract<LayerWithEditorState, { type: 'video' }>;

// Everything a person sets on a media layer besides its file: box, turn, order, look, timing.
const config = {
    cx: 400,
    cy: 300,
    width: 640,
    height: 360,
    rotation: 12,
    scaleX: -1,
    scaleY: 1,
    zIndex: 7,
    visible: true,
    label: 'Harbour at dawn',
    timedImage: true,
    filters: {
        enabled: true,
        grayscale: true,
        invert: false,
        brightness: 120,
        contrast: 90,
        hueRotate: 15,
        saturation: 80,
        blur: 2
    },
    motion: {
        easing: 'smooth',
        repeat: true,
        frames: [
            { at: 0, dx: 0, dy: 80, turn: 0, opacity: 0 },
            { at: 1000, dx: 0, dy: 0, turn: 0, opacity: 0.6 }
        ]
    }
};
const pyramid = (assetId: string) =>
    ImageDeepZoomLayer.parse({
        schemaVersion: 1,
        width: 8000,
        height: 4500,
        assetId,
        previewUrl: assetId + '-preview.webp',
        tiles: { sourceId: assetId + '-v1', tileSize: 512, maxZoom: 4, format: 'webp' }
    });
const image = LayerSchema.parse({
    numericId: 42,
    type: 'image',
    name: 'harbour-photo',
    url: '/api/assets/harbour.png',
    blurhash: 'old',
    deepZoom: pyramid('harbour'),
    config
}) as Image;
const video = LayerSchema.parse({
    numericId: 43,
    type: 'video',
    name: 'surf',
    url: '/api/assets/surf.mp4',
    blurhash: 'old',
    duration: 30,
    loop: false,
    rvfcActive: true,
    stillImage: 'surf.jpg',
    playback: { status: 'playing', anchorMediaTime: 12.5, anchorServerTime: 1_700_000 },
    config
}) as Video;

/** The layer without the fields that describe its file. */
function kept(layer: Image | Video) {
    const rest: Record<string, unknown> = { ...layer };
    for (const key of ['url', 'blurhash', 'deepZoom', 'stillImage', 'duration', 'playback'])
        delete rest[key];
    return rest;
}

describe('replaceMediaSource', () => {
    test('an image takes the new file and keeps its box, order, look, timing, name and id', () => {
        const next = replaceMediaSource(image, { kind: 'image', url: 'tide.png', blurhash: 'new' });
        expect(next.url).toBe('/api/assets/tide.png');
        expect(next.blurhash).toBe('new');
        expect(kept(next)).toEqual(kept(image));
        expect(next.config).toEqual(image.config);
        expect(next.numericId).toBe(42);
        expect(next.name).toBe('harbour-photo');
        // The old file's deep-zoom pyramid does not describe the new file.
        expect('deepZoom' in next).toBe(false);
        expect(LayerSchema.parse(next)).toEqual(next);
    });

    test('a deep-zoom image takes the new file’s own pyramid', () => {
        const deepZoom = pyramid('tide');
        const next = replaceMediaSource(image, {
            kind: 'image',
            url: '/api/assets/tide.png',
            deepZoom
        });
        expect(next.url).toBe('/api/assets/tide.png');
        expect(next.deepZoom).toEqual(deepZoom);
        expect(next.blurhash).toBe('');
        expect(kept(next)).toEqual(kept(image));
    });

    test('a video takes the new file from its beginning and keeps its box, look and loop', () => {
        const next = replaceMediaSource(video, {
            kind: 'video',
            url: '/api/assets/tide.mp4',
            duration: 8,
            previewUrl: 'tide.jpg',
            serverTime: 2_000_000
        });
        expect(next.url).toBe('/api/assets/tide.mp4');
        expect(next.duration).toBe(8);
        expect(next.stillImage).toBe('tide.jpg');
        expect(next.blurhash).toBe('');
        expect(kept(next)).toEqual(kept(video));
        // The old position means nothing in another file: it plays on, from 0, from now.
        expect(next.playback).toEqual({
            status: 'playing',
            anchorMediaTime: 0,
            anchorServerTime: 2_000_000
        });
        expect(next.loop).toBe(false);
        expect(next.rvfcActive).toBe(true);
        expect(next.name).toBe('surf');
        expect(next.numericId).toBe(43);
        expect(LayerSchema.parse(next)).toEqual(next);
    });

    test('a paused video stays paused, at the start of its new file', () => {
        const paused = {
            ...video,
            playback: { status: 'paused', anchorMediaTime: 20, anchorServerTime: 0 }
        } as Video;
        const next = replaceMediaSource(paused, { kind: 'video', url: 'tide.mp4', duration: 8 });
        expect(next.playback).toEqual({
            status: 'paused',
            anchorMediaTime: 0,
            anchorServerTime: 0
        });
        expect(restartReplacedVideo(next, 2_000_000)).toEqual([
            {
                type: 'video_seek',
                numericId: 43,
                mediaTime: 0,
                issuedAt: 2_000_000,
                playback: { status: 'paused', anchorMediaTime: 0, anchorServerTime: 0 }
            }
        ]);
    });

    test('a playing video restarts through seek and play, which own the timeline', () => {
        const next = replaceMediaSource(video, { kind: 'video', url: 'tide.mp4', duration: 8 });
        expect(restartReplacedVideo(next, 2_000_000).map((m) => m.type)).toEqual([
            'video_seek',
            'video_play'
        ]);
    });

    test('a video without a poster drops the old file’s poster', () => {
        const next = replaceMediaSource(video, { kind: 'video', url: 'tide.mp4', duration: 8 });
        expect('stillImage' in next).toBe(false);
    });

    test('an image only takes an image and a video only a video', () => {
        expect(() => replaceMediaSource(image, { kind: 'video', url: 'a.mp4' })).toThrow(
            'An image can only be replaced by another image.'
        );
        expect(() => replaceMediaSource(video, { kind: 'image', url: 'a.png' })).toThrow(
            'A video can only be replaced by another video.'
        );
    });
});
