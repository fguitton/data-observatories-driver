import type { StageLayout } from '@repo/db/schema';
import { useEffect, useState, type CSSProperties } from 'react';

import { MapWrapper, type WallMapRenderer } from '~/components/MapWrapper';
import { SpatialLayer } from '~/components/SpatialLayer';
import { TiledImage } from '~/components/TiledImage';
import { TimedImage } from '~/components/TimedImage';
import { TimingOverlay } from '~/components/TimingOverlay';
import { WallBackgroundCanvas } from '~/components/WallBackgroundCanvas';
import type { WorkspaceFrame } from '~/components/WorkspaceFrame';
import { resolveIframeSandbox } from '~/lib/iframeSandbox';
import { toCssFilterString } from '~/lib/layerFilters';
import type { Sample } from '~/lib/layerWindow';
import { poseAt } from '~/lib/motion';
import type { Placement } from '~/lib/slideNavigation';
import { getCullingPadding, getLineBounds } from '~/lib/stageGeometry';
import { TEXT_BASE_STYLE } from '~/lib/textRenderConfig';
import {
    getLinePaths,
    type BuiltInBackground,
    type LayerWithWallComponentState
} from '~/lib/types';
import type { WallEngine, Viewport } from '~/lib/wallEngine';
import { WallKeyframes } from '~/lib/wallKeyframes';

/** Same projection, culling, z order and media for a live display and an offline still. */
export function WallSurface({
    engine,
    myViewport,
    stageLayout,
    col,
    row,
    layers,
    placement,
    background,
    previewing = false,
    workspaceCommit,
    projectId,
    wallId,
    customRenderUrl,
    customRenderCompat,
    customRenderProxy,
    physicalViewport,
    physicalScale,
    imageEpoch,
    iframeGateCycle = 0,
    markIframeReady,
    frameabilityByUrl = {},
    Frame,
    capture = false
}: {
    engine: WallEngine | null;
    myViewport: Viewport;
    stageLayout: StageLayout;
    col: number;
    row: number;
    layers: LayerWithWallComponentState[];
    placement?: Placement;
    background?: BuiltInBackground;
    previewing?: boolean;
    workspaceCommit?: string;
    projectId?: string;
    wallId: string | null;
    customRenderUrl?: string;
    customRenderCompat?: boolean;
    customRenderProxy?: boolean;
    physicalViewport: { width: number; height: number };
    physicalScale: number;
    imageEpoch: number | null;
    iframeGateCycle?: number;
    markIframeReady: (key: string, cycle: number) => void;
    frameabilityByUrl?: Record<string, { ok: boolean; reason?: string; fallback?: string }>;
    Frame: typeof WorkspaceFrame;
    capture?: boolean;
}) {
    const isClient = typeof window !== 'undefined';
    const { columns, rows, screenWidth, screenHeight } = stageLayout;
    const [spatial] = useState(() => new Map<number, Sample>());
    const [mapRenderers] = useState(() => new Map<number, WallMapRenderer>());
    useEffect(() => {
        engine?.invalidateViewport();
        const tracks = !capture && imageEpoch !== null ? new WallKeyframes(myViewport) : null;
        let frameId: number;
        const loop = (frame = performance.now()) => {
            const now = engine?.frameTime(frame) ?? Date.now();
            const elapsed = now - (imageEpoch ?? 0);
            tracks?.sync(frame, elapsed);
            const shadow = engine?.spatialShadow;
            engine?.renderLayers(now, (layer) => {
                if (!layer.el) return;
                if (!layer.config.visible) {
                    tracks?.stop(layer.el);
                    layer.el.style.opacity = '0';
                    layer.visible = false;
                    return;
                }

                const base = engine.calculateCurrentPosition(layer, now);
                const track = layer.config.motion;
                const pose =
                    track &&
                    imageEpoch !== null &&
                    (layer.type === 'text' || layer.type === 'shape')
                        ? poseAt(track, now - imageEpoch)
                        : null;
                const pos = pose
                    ? {
                          ...base,
                          cx: base.cx + pose.dx,
                          cy: base.cy + pose.dy,
                          rotation: base.rotation + pose.turn
                      }
                    : base;
                const effectivePos =
                    layer.type === 'line'
                        ? (() => {
                              const bounds = getLineBounds(getLinePaths(layer).flat());
                              if (!bounds) return pos;
                              return {
                                  ...pos,
                                  cx: bounds.cx,
                                  cy: bounds.cy,
                                  width: bounds.width,
                                  height: bounds.height
                              };
                          })()
                        : pos;

                // --- UPGRADED CLIENT-SIDE CULLING MATH (Rotated AABB) ---
                // 1. Get the scaled width and height
                const sw = Math.abs(effectivePos.width * effectivePos.scaleX);
                const sh = Math.abs(effectivePos.height * effectivePos.scaleY);

                // 2. Convert degrees to radians for JS Math functions
                const rad = effectivePos.rotation * (Math.PI / 180);

                // 3. Calculate the true dynamic bounding box of the rotated rectangle
                const cullingPadding = getCullingPadding(layer, effectivePos);
                const radiusX =
                    (sw / 2) * Math.abs(Math.cos(rad)) +
                    (sh / 2) * Math.abs(Math.sin(rad)) +
                    cullingPadding;
                const radiusY =
                    (sw / 2) * Math.abs(Math.sin(rad)) +
                    (sh / 2) * Math.abs(Math.cos(rad)) +
                    cullingPadding;

                // Protect against network NaN poisoning
                if (isNaN(radiusX) || isNaN(radiusY)) return;

                // 4. Evaluate against the screen viewport
                const isVisible =
                    effectivePos.cx + radiusX > myViewport.x &&
                    effectivePos.cx - radiusX < myViewport.x + myViewport.w &&
                    effectivePos.cy + radiusY > myViewport.y &&
                    effectivePos.cy - radiusY < myViewport.y + myViewport.h;

                shadow?.observe(layer.numericId, effectivePos, isVisible, cullingPadding, now);
                const resample = spatial.get(layer.numericId)?.(
                    effectivePos,
                    layer.targetPos,
                    myViewport,
                    isVisible,
                    frame
                );
                if (isVisible) {
                    const localX = effectivePos.cx - effectivePos.width / 2 - myViewport.x;
                    const localY = effectivePos.cy - effectivePos.height / 2 - myViewport.y;

                    layer.visible = true;
                    const style = layer.el.style;
                    const width = `${effectivePos.width}px`;
                    const height = `${effectivePos.height}px`;
                    if (style.width !== width) style.width = width;
                    if (style.height !== height) style.height = height;
                    // Live moves have unpredictable destinations. Keep sampling until the
                    // final transform settles, then resume on the original slide timeline.
                    if (
                        pose &&
                        track &&
                        (!layer.animStartTime || now >= layer.animStartTime + layer.animDuration) &&
                        tracks?.play(layer.el, track, layer.targetPos, frame, elapsed)
                    )
                        return resample;
                    tracks?.stop(layer.el);
                    layer.el.style.transform = `translate3d(${localX}px, ${localY}px, 0) rotate(${effectivePos.rotation}deg) scale(${effectivePos.scaleX}, ${effectivePos.scaleY})`;
                    const opacity = String(pose?.opacity ?? 1);
                    if (style.opacity !== opacity) style.opacity = opacity;
                    if (layer.type === 'map') {
                        mapRenderers.get(layer.numericId)?.({
                            ...layer.config,
                            ...effectivePos
                        });
                    }
                } else {
                    tracks?.stop(layer.el);
                    layer.visible = false;
                    if (layer.el.style.opacity !== '0') layer.el.style.opacity = '0';
                }
                return resample;
            });
            frameId = requestAnimationFrame(loop);
        };

        frameId = requestAnimationFrame(loop);
        return () => {
            cancelAnimationFrame(frameId);
            tracks?.dispose();
        };
    }, [engine, myViewport, mapRenderers, spatial, imageEpoch, capture]);
    const stage = layers
        .filter((layer) => layer.config.visible)
        .map((layer) => {
            // Share the exact same spatial and registry logic across both media types
            const commonProps = {
                ref: (el: HTMLElement | null) => {
                    if (el) engine?.registerLayer(layer, el);
                },
                style: {
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    transformOrigin: '50% 50%',
                    // transition: 'all .1s ease-out',
                    width: `${layer.config.width}px`,
                    height: `${layer.config.height}px`,
                    maxWidth: 'none',
                    maxHeight: 'none',
                    filter: toCssFilterString(layer.config.filters),
                    zIndex: layer.config.zIndex
                } as CSSProperties
            };

            if (layer.type === 'image')
                return (
                    <div key={layer.numericId} {...commonProps}>
                        <SpatialLayer
                            id={layer.numericId}
                            registry={spatial}
                            engine={engine}
                            skip={() => markIframeReady('img:' + layer.numericId, iframeGateCycle)}
                        >
                            {(visibility) =>
                                layer.deepZoom ? (
                                    <TiledImage
                                        image={layer.deepZoom}
                                        onReady={() => {
                                            visibility.ready();
                                            markIframeReady(
                                                `img:${layer.numericId}`,
                                                iframeGateCycle
                                            );
                                        }}
                                    />
                                ) : engine &&
                                  imageEpoch !== null &&
                                  (layer.config.timedImage ??
                                      /\.(gif|apng)(?:$|[?#])/i.test(layer.url)) ? (
                                    <TimedImage
                                        key={layer.url + ':' + imageEpoch}
                                        src={layer.url}
                                        engine={engine}
                                        epoch={imageEpoch}
                                        ready={() => {
                                            visibility.ready();
                                            markIframeReady(
                                                `img:${layer.numericId}`,
                                                iframeGateCycle
                                            );
                                        }}
                                    />
                                ) : (
                                    <img
                                        src={layer.url}
                                        alt={`Layer ${layer.numericId}`}
                                        loading="eager"
                                        fetchPriority="high"
                                        width="100%"
                                        height="100%"
                                        decoding="async"
                                        className="block h-full w-full object-fill"
                                        onLoad={() => {
                                            visibility.ready();
                                            markIframeReady(
                                                `img:${layer.numericId}`,
                                                iframeGateCycle
                                            );
                                        }}
                                        onError={() =>
                                            markIframeReady(
                                                `img:${layer.numericId}`,
                                                iframeGateCycle
                                            )
                                        }
                                    />
                                )
                            }
                        </SpatialLayer>
                    </div>
                );

            if (layer.type === 'text') {
                return (
                    <div
                        key={layer.numericId}
                        {...commonProps}
                        style={{
                            ...commonProps.style,
                            ...TEXT_BASE_STYLE,
                            overflow: 'hidden'
                        }}
                        dangerouslySetInnerHTML={{ __html: layer.textHtml }}
                    />
                );
            }

            if (layer.type === 'map') {
                if (!projectId) return null;
                return (
                    <MapWrapper
                        key={layer.numericId}
                        {...commonProps}
                        layer={layer}
                        projectId={projectId}
                        pixelRatio={physicalScale * (isClient ? window.devicePixelRatio : 1)}
                        wall={{ viewport: myViewport, renderers: mapRenderers }}
                    />
                );
            }

            if (layer.type === 'web') {
                if (layer.url.startsWith('vizzy:') && projectId && wallId) {
                    return (
                        <div
                            key={
                                layer.numericId +
                                ':' +
                                iframeGateCycle +
                                JSON.stringify(layer.programValues)
                            }
                            {...commonProps}
                        >
                            <SpatialLayer
                                id={layer.numericId}
                                registry={spatial}
                                engine={engine}
                                skip={() =>
                                    markIframeReady('web:' + layer.numericId, iframeGateCycle)
                                }
                            >
                                {(visibility) => (
                                    <Frame
                                        visibility={visibility}
                                        project={projectId}
                                        commit={workspaceCommit}
                                        wall={wallId}
                                        entry={layer.url.slice(6)}
                                        slide={placement?.event}
                                        context={{
                                            col,
                                            row,
                                            layout: stageLayout,
                                            parameters: layer.programValues
                                        }}
                                        ready={() =>
                                            markIframeReady(
                                                'web:' + layer.numericId,
                                                iframeGateCycle
                                            )
                                        }
                                    />
                                )}
                            </SpatialLayer>
                        </div>
                    );
                }
                const webScale = layer.scale || 1;
                const shouldProxy =
                    layer.proxy === true && !!layer.url && /^https?:\/\//i.test(layer.url);
                const normalizedUrl = (layer.url ?? '').trim();
                const hasUsableUrl = !!normalizedUrl && /^https?:\/\//i.test(normalizedUrl);
                const frameability =
                    hasUsableUrl && layer.proxy !== true
                        ? (frameabilityByUrl[normalizedUrl] ?? null)
                        : null;
                const fallbackFromPrecheck =
                    frameability && !frameability.ok
                        ? (frameability.fallback ?? '/web-nonet?l=wall')
                        : null;
                const iframeSrc = shouldProxy
                    ? `/api/proxy?url=${encodeURIComponent(normalizedUrl)}`
                    : hasUsableUrl && frameability === null
                      ? '/web-placeholder?l=wall'
                      : hasUsableUrl && frameability?.ok === true
                        ? normalizedUrl
                        : (fallbackFromPrecheck ?? '/web-nonet?l=wall');
                const iframeProps = {
                    ref: commonProps.ref,
                    style: {
                        ...commonProps.style,
                        width: `${layer.config.width / webScale}px`,
                        height: `${layer.config.height / webScale}px`,
                        cursor: 'none',
                        pointerEvents: 'none' as const,
                        transform: `scale(${webScale})`,
                        transformOrigin: '0 0'
                    }
                };
                return (
                    <iframe
                        key={`${layer.numericId}:${iframeGateCycle}`}
                        {...iframeProps}
                        src={iframeSrc}
                        title={`Web layer ${layer.numericId}`}
                        sandbox={resolveIframeSandbox(iframeSrc)}
                        onLoad={() => {
                            markIframeReady(`web:${layer.numericId}`, iframeGateCycle);
                        }}
                        onError={(e) => {
                            markIframeReady(`web:${layer.numericId}`, iframeGateCycle);
                            const iframe = e.currentTarget;
                            if (
                                !iframe.src.includes('/web-nonet') &&
                                !iframe.src.includes('/web-corsissue')
                            ) {
                                const fallback = '/web-nonet?l=wall';
                                iframe.setAttribute('sandbox', resolveIframeSandbox(fallback));
                                iframe.src = fallback;
                            }
                        }}
                        className="bg-bg"
                    />
                );
            }

            if (layer.type === 'video' && !capture && layer.loop !== false)
                return (
                    <div key={layer.numericId + ':' + layer.url} {...commonProps} data-wall-loop="">
                        <video
                            src={layer.url}
                            muted
                            playsInline
                            preload="auto"
                            loop
                            className="h-full w-full object-fill"
                        />
                        <video
                            hidden
                            muted
                            playsInline
                            preload="none"
                            className="h-full w-full object-fill"
                        />
                    </div>
                );

            if (layer.type === 'video')
                return (
                    <video
                        key={layer.numericId}
                        {...commonProps}
                        data-capture-start={capture ? layer.playback.anchorMediaTime : undefined}
                        data-capture-playing={
                            capture ? String(layer.playback.status === 'playing') : undefined
                        }
                        src={layer.url}
                        preload="auto"
                        muted
                        playsInline
                        loop={layer.loop ?? true}
                        className="object-fill"
                    />
                );

            if (layer.type === 'line') {
                const linePaths = getLinePaths(layer);
                const bounds = getLineBounds(linePaths.flat());
                if (!bounds) return null;
                return (
                    <div
                        key={layer.numericId}
                        {...commonProps}
                        className="origin-top-left"
                        style={{
                            ...commonProps.style,
                            width: `${bounds.width}px`,
                            height: `${bounds.height}px`
                        }}
                    >
                        <svg
                            width={bounds.width}
                            height={bounds.height}
                            className="overflow-visible"
                            xmlns="http://www.w3.org/2000/svg"
                        >
                            {linePaths.map((line, pathIndex) => {
                                const points = [];
                                for (let i = 0; i < line.length; i += 2) {
                                    points.push(
                                        `${Math.round(line[i] - bounds.cx + bounds.width / 2)},${Math.round(line[i + 1] - bounds.cy + bounds.height / 2)}`
                                    );
                                }
                                return (
                                    <polyline
                                        key={`line-path-${pathIndex}`}
                                        points={points.join(' ')}
                                        fill="none"
                                        stroke={layer.strokeColor}
                                        strokeWidth={layer.strokeWidth}
                                        strokeDasharray={layer.strokeDash.join(' ')}
                                        strokeDashoffset={(layer.strokeDash[0] ?? 0) / 2}
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    />
                                );
                            })}
                        </svg>
                    </div>
                );
            }

            if (layer.type === 'shape') {
                if (layer.shape === 'rectangle')
                    return (
                        <div key={layer.numericId} {...commonProps}>
                            <svg
                                width={layer.config.width}
                                height={layer.config.height}
                                className="overflow-visible"
                                xmlns="http://www.w3.org/2000/svg"
                            >
                                <rect
                                    x={0}
                                    y={0}
                                    width={layer.config.width}
                                    height={layer.config.height}
                                    rx={layer.cornerRadius}
                                    ry={layer.cornerRadius}
                                    fill={layer.fill}
                                    stroke={layer.strokeColor}
                                    strokeDasharray={layer.strokeDash.join(' ')}
                                    strokeDashoffset={(layer.strokeDash[0] ?? 0) / 2}
                                    strokeWidth={layer.strokeWidth}
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    overflow="visible"
                                    //    rx=""
                                />
                            </svg>
                        </div>
                    );

                if (layer.shape === 'oval')
                    return (
                        <div key={layer.numericId} {...commonProps}>
                            <svg
                                width={layer.config.width}
                                height={layer.config.height}
                                className="overflow-visible"
                                xmlns="http://www.w3.org/2000/svg"
                            >
                                <ellipse
                                    cx={layer.config.width / 2}
                                    cy={layer.config.height / 2}
                                    rx={layer.config.width / 2}
                                    ry={layer.config.height / 2}
                                    fill={layer.fill}
                                    stroke={layer.strokeColor}
                                    strokeDasharray={layer.strokeDash.join(' ')}
                                    strokeWidth={layer.strokeWidth}
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    overflow="visible"
                                />
                            </svg>
                        </div>
                    );
            }
            return null;
        });

    const stageContent = (() => {
        if (!customRenderUrl) return stage;
        const iframeSrc = new URL(customRenderUrl);
        if (!customRenderCompat) {
            iframeSrc.searchParams.set('c', String(col));
            iframeSrc.searchParams.set('r', String(row));
        }
        const finalSrc =
            customRenderProxy && /^https?:\/\//i.test(iframeSrc.toString())
                ? `/api/proxy?url=${encodeURIComponent(iframeSrc.toString())}`
                : iframeSrc.toString();
        const worldWidth = screenWidth * columns;
        const worldHeight = screenHeight * rows;
        return (
            <iframe
                key={`custom-render:${iframeGateCycle}`}
                title="Project display"
                src={finalSrc}
                sandbox={resolveIframeSandbox(finalSrc)}
                style={{
                    position: 'absolute',
                    top: customRenderCompat ? `${-myViewport.y}px` : 0,
                    left: customRenderCompat ? `${-myViewport.x}px` : 0,
                    width: customRenderCompat ? `${worldWidth}px` : `${screenWidth}px`,
                    height: customRenderCompat ? `${worldHeight}px` : `${screenHeight}px`,
                    cursor: 'none',
                    pointerEvents: 'none',
                    border: 'none'
                }}
                allow="autoplay; fullscreen"
                onLoad={() => {
                    markIframeReady('custom-render', iframeGateCycle);
                }}
                onError={() => {
                    markIframeReady('custom-render', iframeGateCycle);
                }}
            />
        );
    })();

    const physicalLeft = (physicalViewport.width - screenWidth * physicalScale) / 2;
    const physicalTop = (physicalViewport.height - screenHeight * physicalScale) / 2;

    return (
        <div
            className="absolute overflow-hidden bg-black"
            style={{
                left: physicalLeft,
                top: physicalTop,
                width: screenWidth,
                height: screenHeight,
                transform: `scale(${physicalScale})`,
                transformOrigin: 'top left'
            }}
        >
            {engine && !capture && (
                <TimingOverlay previewing={previewing} engine={engine} col={col} row={row} />
            )}
            {background && (
                <WallBackgroundCanvas
                    capture={capture}
                    background={background}
                    col={col}
                    row={row}
                    layout={stageLayout}
                    getNow={engine ? (frame) => engine.frameTime(frame) : Date.now}
                />
            )}
            {placement?.name && projectId && workspaceCommit && wallId && !customRenderUrl && (
                <div className="pointer-events-none absolute inset-0 overflow-hidden">
                    <Frame
                        key={placement.key}
                        project={projectId}
                        commit={workspaceCommit}
                        wall={wallId}
                        entry={'slide/' + placement.name}
                        slide={placement.event}
                        context={{ col, row, layout: stageLayout }}
                    />
                </div>
            )}
            {!placement?.name && !customRenderUrl && projectId && workspaceCommit && wallId && (
                <div className="pointer-events-none absolute inset-0">
                    <Frame
                        project={projectId}
                        commit={workspaceCommit}
                        wall={wallId}
                        key={placement?.event.launchId}
                        entry="application/Project"
                        slide={placement?.event}
                        context={{ col, row, layout: stageLayout }}
                    />
                </div>
            )}
            <div className="absolute inset-0 isolate">{stageContent}</div>
        </div>
    );
}
