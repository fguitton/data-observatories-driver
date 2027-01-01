'use client';

import type Konva from 'konva';
import type { KonvaEventObject } from 'konva/lib/Node';
import { useEffect, useMemo, useState, useRef } from 'react';
import { Group, Image, Rect, Text } from 'react-konva';

import { EditorEngine } from '~/lib/editorEngine';
import { applyKonvaFilters } from '~/lib/konvaFilters';
import type { LayerWithEditorState } from '~/lib/types';

import { pauseVideoAt, syncVideo } from '../lib/playbackTiming';

export function KonvaVideo({
    layer,
    isDrawing,
    isPinching,
    isLocked,
    opacity,
    onSelect,
    onTransform,
    onTransformEnd
}: {
    layer: Extract<LayerWithEditorState, { type: 'video' }>;
    isDrawing: boolean;
    isPinching: boolean;
    isLocked: boolean;
    opacity?: number;
    onSelect: (e: KonvaEventObject<MouseEvent | TouchEvent>) => void;
    onTransform: (e: KonvaEventObject<Event>) => void;
    onTransformEnd: (e: KonvaEventObject<Event>) => void;
}) {
    const imageRef = useRef<Konva.Image>(null);
    const [imgElement, setImgElement] = useState<HTMLImageElement | null>(null);
    const videoSource = useMemo(
        () => (layer.isUploading ? null : { url: layer.url, id: layer.numericId }),
        [layer.isUploading, layer.url, layer.numericId]
    );
    const [loadedVideo, setLoadedVideo] = useState<{
        source: typeof videoSource;
        element: HTMLVideoElement;
    }>();
    const videoElement = loadedVideo?.source === videoSource ? loadedVideo?.element : undefined;

    useEffect(() => {
        // Only the optimistic upload URL is an image. Don't download the MP4
        // a second time through an Image element.
        if (!layer.isUploading) return;
        const i = new window.Image();
        if (!layer.url.startsWith('blob:') && !layer.url.startsWith('data:')) {
            i.crossOrigin = 'anonymous';
        }
        i.onload = () => {
            setImgElement(i);
            imageRef.current?.getLayer()?.batchDraw();
        };
        i.src = layer.url;
        return () => {
            i.onload = null;
        };
    }, [layer.isUploading, layer.url, layer.numericId]);

    useEffect(() => {
        if (!videoSource) return;

        const vid = document.createElement('video');
        if (!videoSource.url.startsWith('blob:') && !videoSource.url.startsWith('data:')) {
            vid.crossOrigin = 'anonymous';
        }
        vid.muted = true;
        vid.preload = 'auto';
        vid.playsInline = true;

        const loaded = () => {
            setLoadedVideo({ source: videoSource, element: vid });
        };
        // Force a canvas paint the exact millisecond the browser has a frame ready
        const drawable = () => {
            setImgElement(null);
            imageRef.current?.getLayer()?.batchDraw();
        };
        vid.addEventListener('loadedmetadata', loaded);
        vid.addEventListener('canplay', drawable);

        vid.src = videoSource.url;

        return () => {
            vid.removeEventListener('loadedmetadata', loaded);
            vid.removeEventListener('canplay', drawable);
            vid.pause();
            vid.removeAttribute('src');
            vid.load();
        };
    }, [videoSource]);

    // Seamlessly toggle loop without unmounting the video
    useEffect(() => {
        // oxlint-disable-next-line react-hooks-js/immutability
        if (videoElement) videoElement.loop = layer.loop ?? true;
    }, [layer.loop, videoElement]);

    useEffect(() => {
        // Avoid caching live video frames; apply filters only to static image fallback/upload states.
        if (imgElement) applyKonvaFilters(imageRef.current, layer.config.filters);
        else applyKonvaFilters(imageRef.current, undefined);
    }, [imgElement, layer.config.filters, layer.config.width, layer.config.height]);

    // 3. Playback Loop (Completely bypasses React state for 60fps performance)
    useEffect(() => {
        if (!videoElement) return;
        const engine = EditorEngine.getInstance();
        const pbRef = { current: engine.getPlayback(layer.numericId) || layer.playback };

        const repaint = () => imageRef.current?.getLayer()?.batchDraw();
        const applyPause = () => {
            const pb = pbRef.current;
            if (pb.status !== 'paused' || videoElement.readyState === 0) return;
            pauseVideoAt(videoElement, pb.anchorMediaTime);
            if (!videoElement.seeking) repaint();
        };
        videoElement.addEventListener('loadedmetadata', applyPause);
        videoElement.addEventListener('seeked', repaint);
        applyPause();
        const unsubscribe = engine.subscribeToPlayback((id, pb) => {
            if (id !== layer.numericId) return;
            pbRef.current = pb;
            applyPause();
        });

        let frameId: number;
        const loop = () => {
            const pb = pbRef.current;
            if (pb?.status === 'playing') {
                const now = engine.getServerTime();
                if (now >= pb.anchorServerTime) {
                    const { ended } = syncVideo(
                        videoElement,
                        pb,
                        now,
                        layer.duration,
                        layer.loop ?? true
                    );
                    if (!ended && videoElement.paused) videoElement.play().catch(() => {});
                    imageRef.current?.getLayer()?.batchDraw();
                }
            }
            frameId = requestAnimationFrame(loop);
        };
        frameId = requestAnimationFrame(loop);

        return () => {
            videoElement.removeEventListener('loadedmetadata', applyPause);
            videoElement.removeEventListener('seeked', repaint);
            unsubscribe();
            cancelAnimationFrame(frameId);
        };
    }, [videoElement, layer.numericId, layer.loop, layer.duration, layer.playback]);

    return (
        <Group
            id={layer.numericId.toString()}
            x={layer.config.cx}
            y={layer.config.cy}
            scaleX={layer.config.scaleX}
            scaleY={layer.config.scaleY}
            rotation={layer.config.rotation}
            width={layer.config.width}
            height={layer.config.height}
            offsetX={layer.config.width / 2}
            offsetY={layer.config.height / 2}
            opacity={opacity}
            listening={!isDrawing}
            draggable={!isDrawing && !isPinching && !isLocked}
            onClick={onSelect}
            onTap={onSelect}
            onDragMove={onTransform}
            onTransform={onTransform}
            onDragEnd={onTransformEnd}
            onTransformEnd={onTransformEnd}
        >
            <Image
                ref={imageRef}
                image={imgElement ?? videoElement ?? undefined}
                width={layer.config.width}
                height={layer.config.height}
            />
            {layer.isUploading && (
                <>
                    <Rect
                        width={layer.config.width}
                        height={layer.config.height}
                        fill="rgba(0,0,0,0.6)"
                    />
                    {/* Centered progress bar */}
                    <Rect
                        x={layer.config.width * 0.1}
                        y={layer.config.height / 2 - 20}
                        width={layer.config.width * 0.8}
                        height={40}
                        fill="#222"
                        cornerRadius={20}
                    />
                    <Rect
                        x={layer.config.width * 0.1}
                        y={layer.config.height / 2 - 20}
                        width={
                            layer.config.width *
                            0.8 *
                            ((layer.mediaProgress ?? layer.progress ?? 0) / 100)
                        }
                        height={40}
                        fill="#4caf50"
                        cornerRadius={20}
                    />
                    <Text
                        x={layer.config.width * 0.1}
                        y={layer.config.height / 2 + 40}
                        text={
                            (layer.progress ?? 0) < 100
                                ? 'Uploading ' + (layer.progress ?? 0) + '%'
                                : layer.mediaProgress == null
                                  ? 'Preparing video…'
                                  : 'Transcoding ' + layer.mediaProgress + '%'
                        }
                        fill="white"
                        fontSize={48}
                        fontFamily="Arial"
                    />
                </>
            )}
        </Group>
    );
}
