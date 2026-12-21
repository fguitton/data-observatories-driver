import { connectGalleryController } from '@dsi-icl/vizzy-sdk/controller';
import {
    ArrowsInSimpleIcon,
    ArrowsOutSimpleIcon,
    BroadcastIcon,
    CaretLeftIcon,
    CaretRightIcon,
    CircleNotchIcon,
    MonitorIcon,
    PlugsIcon,
    ProhibitIcon
} from '@phosphor-icons/react';
import { useAuth } from '@repo/auth/tanstack/hooks';
import { DEFAULT_STAGE_LAYOUT, type StageLayout } from '@repo/db/schema';
import { Button } from '@repo/ui/components/button';
import {
    ResizableHandle,
    ResizablePanel,
    ResizablePanelGroup
} from '@repo/ui/components/resizable';
import { useMediaQuery } from '@repo/ui/hooks/use-media-query';
import { cn } from '@repo/ui/lib/utils';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useLocation } from '@tanstack/react-router';
import type { KonvaEventObject } from 'konva/lib/Node';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Stage, Layer as KonvaLayer, Rect, Ellipse, Line, Circle } from 'react-konva';
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';

import { BuiltInStill } from '~/components/BuiltInStill';
import {
    ControllerSideBar,
    useGalleryEscape,
    postGalleryControllerAction
} from '~/components/controller/ControllerSideBar';
import { ControllerToolbar } from '~/components/ControllerToolbar';
import { useDeviceRecovery } from '~/components/DeviceRecovery';
import { useDarkRoom } from '~/components/gallery/useDarkRoom';
import { KonvaLineSegments } from '~/components/KonvaLineSegments';
import { QrCode } from '~/components/QrCode';
import { ReadOnlyMediaLayer, ReadOnlyTextLayer } from '~/components/ReadOnlyLayers';
import { ViewerSlatePreview } from '~/components/ViewerSlatePreview';
import { WorkspaceFrame } from '~/components/WorkspaceFrame';
import { ControllerEngine } from '~/lib/controllerEngine';
import { controllerStageScale } from '~/lib/controllerStageScale';
import { useControllerStore } from '~/lib/controllerStore';
import { getOrCreateDeviceIdentity } from '~/lib/deviceIdentity';
import { adjustEraserWidth } from '~/lib/eraser';
import { MIN_LAYER_DIMENSION } from '~/lib/fitSizeToViewport';
import { eraseLinePaths } from '~/lib/lineEraser';
import { isTouchEvent } from '~/lib/pointerEvents';
import { roomScreens } from '~/lib/roomScreens';
import { navigateSlide, type Placement } from '~/lib/slideNavigation';
import { getLineBounds } from '~/lib/stageGeometry';
import {
    getLinePaths,
    migrateLegacyLayers,
    type LayerWithEditorState,
    type SlideProgram
} from '~/lib/types';
import { publishedProjectsQueryOptions } from '~/server/projects.queries';

const DEFAULT_STAGE_SCALE_FACTOR = 0.15;
const HYDRATE_TIMEOUT_MS = 2000;
const TEMP_BOUND_SLIDE_ID = '__bound-current__';

export const Route = createFileRoute('/controller/')({
    head: () => ({
        meta: [{ title: 'Controller · Vizzy Studio' }]
    }),
    component: Controller
});

interface BindingStatus {
    bound: boolean;
    projectId?: string;
    commitId?: string;
    slideId?: string;
    customRenderUrl?: string;
    boundSource?: 'live' | 'gallery' | 'signage';
}

interface SlideEntry {
    id: string;
    name: string;
    order: number;
    layers: LayerWithEditorState[];
    layerCount: number;
    program?: SlideProgram;
}

interface RenderState {
    hydrationReady: boolean;
    customRenderUrl?: string;
}

interface ControllerEraseTarget {
    layer: LayerWithEditorState;
    paths: number[][];
    radius: number;
    changed: boolean;
    failed: boolean;
}

interface ControllerEraseGesture {
    slideId: string;
    targets: ControllerEraseTarget[];
    didProcessBatch: boolean;
}

function buildLineLayer(
    line: number[],
    strokeColor: string,
    strokeWidth: number,
    strokeDash: number[],
    existingLayers: LayerWithEditorState[]
): LayerWithEditorState | null {
    let minX: number | null = null;
    let minY: number | null = null;
    let maxX: number | null = null;
    let maxY: number | null = null;

    for (let i = 0; i < line.length; i += 2) {
        const x = line[i];
        const y = line[i + 1];
        if (minX === null || minY === null || maxX === null || maxY === null) {
            minX = x;
            minY = y;
            maxX = x;
            maxY = y;
        }
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
    }

    if (minX === null || minY === null || maxX === null || maxY === null) return null;
    const rawWidth = maxX - minX;
    const rawHeight = maxY - minY;
    const width = Math.max(1, Math.round(rawWidth));
    const height = Math.max(1, Math.round(rawHeight));
    const cx = Math.round(minX + rawWidth / 2);
    const cy = Math.round(minY + rawHeight / 2);

    const nextNumericId =
        existingLayers.reduce((max, layer) => Math.max(max, layer.numericId), 0) + 10;
    const nextZIndex =
        existingLayers.reduce((max, layer) => Math.max(max, layer.config.zIndex), 0) + 5;

    return {
        numericId: nextNumericId,
        type: 'line',
        config: {
            cx,
            cy,
            width,
            height,
            rotation: 0,
            scaleX: 1,
            scaleY: 1,
            zIndex: nextZIndex,
            visible: true
        },
        line: line.map((p) => Math.round(p)),
        strokeColor,
        strokeWidth,
        strokeDash
    };
}

function Controller() {
    const lastX = useRef(0);
    const stageLastX = useRef(0);

    const stageSlot = useRef<HTMLDivElement>(null);
    // The slot remounts when the layout switches at 1024 px; the scale follows the current one.
    const [stageSlotNode, setStageSlotNode] = useState<HTMLDivElement | null>(null);
    const attachStageSlot = useCallback((node: HTMLDivElement | null) => {
        stageSlot.current = node;
        setStageSlotNode(node);
    }, []);
    const [stageScaleFactor, setStageScaleFactor] = useState(DEFAULT_STAGE_SCALE_FACTOR);
    const [wholeWall, setWholeWall] = useState(false);
    const [stageLayout, setStageLayout] = useState<StageLayout>({ ...DEFAULT_STAGE_LAYOUT });
    const { columns, rows, screenWidth, screenHeight } = stageLayout;
    const [activeSlideId, setActiveSlideId] = useState<string | null>(null);
    const [requestedSlideId, setRequestedSlideId] = useState<string | null>(null);
    const searchStr = useLocation({
        select: (location) => location.searchStr
    });
    const { wallId, mountLocation } = useMemo(() => {
        const params = new URLSearchParams(searchStr);
        return {
            wallId: params.get('w')?.trim(),
            mountLocation: params.get('l')?.trim()
        };
    }, [searchStr]);

    const [renewal, setRenewal] = useState<{ initial: string; wall: string; token: string }>();
    const showHideHeadAndFoot = mountLocation === 'gallery';
    // Inside the Gallery: a dark room (decision 51) and the side bar's actions (decision 54).
    const gallery = showHideHeadAndFoot;
    // Side bar beside the wall view from 1024 px; a strip below it on tablets and phones.
    const wide = useMediaQuery('(min-width: 1024px)');
    useDarkRoom(gallery);
    useGalleryEscape(gallery);

    const embedded = gallery && typeof window !== 'undefined' && window.parent !== window;
    useEffect(() => {
        if (!embedded || !wallId) return;
        return connectGalleryController(window.location.origin, wallId, (token) => {
            setRenewal((previous) => ({
                wall: wallId,
                token,
                initial: previous?.wall === wallId ? previous.initial : token
            }));
        });
    }, [embedded, wallId]);

    const grant = embedded && renewal?.wall === wallId ? renewal : undefined;
    const portalToken = grant?.initial;
    const engine = useMemo(
        () =>
            typeof window !== 'undefined' && wallId && (!embedded || portalToken)
                ? ControllerEngine.getInstance(wallId, portalToken)
                : null,
        [wallId, embedded, portalToken]
    );
    useEffect(() => {
        if (engine && grant && grant.token !== grant.initial) engine.renew(grant.token);
    }, [engine, grant]);
    const [placement, setPlacement] = useState<Placement>();
    useEffect(
        () => engine?.onHydrate((data) => setPlacement((last) => navigateSlide(last, data))),
        [engine]
    );
    const [expanded, setExpanded] = useState(false);
    const [binding, setBinding] = useState<BindingStatus>({ bound: false });
    // The standalone page names what it controls (D07); inside the Gallery the card does.
    const { user } = useAuth();
    const { data: published } = useQuery({
        ...publishedProjectsQueryOptions(user?.email ?? null),
        enabled: !gallery && Boolean(binding.projectId)
    });
    const projectName = published?.find((p) => p.id === binding.projectId)?.name ?? null;
    const [screenReport, setScreenReport] = useState<{
        wallId: string;
        complete: boolean;
        online: { c: number; r: number }[];
    }>();
    const [takeover, setTakeover] = useState(false);
    useEffect(() => {
        if (!embedded) return;
        const receive = (event: MessageEvent) => {
            if (
                event.origin === window.location.origin &&
                event.source === window.parent &&
                event.data?.type === 'vizzy:takeover' &&
                event.data.wallId === wallId
            )
                setTakeover(event.data.pending === true);
        };
        window.addEventListener('message', receive);
        window.parent.postMessage(
            { type: 'vizzy:takeover-status', wallId },
            window.location.origin
        );
        return () => window.removeEventListener('message', receive);
    }, [embedded, wallId]);
    const [deviceEnrollmentId, setDeviceEnrollmentId] = useState<string | null>(null);
    const [enrollmentPayload, setEnrollmentPayload] = useState<string | null>(null);
    const [renderState, setRenderState] = useState<RenderState>({ hydrationReady: false });
    const [hasBindingSignal, setHasBindingSignal] = useState(false);
    const [slides, setSlides] = useState<SlideEntry[]>([]);
    const [pendingSlideId, setPendingSlideId] = useState<string | null>(null);
    const slidesRef = useRef<SlideEntry[]>([]);
    const eraserGestureRef = useRef<ControllerEraseGesture | null>(null);
    const lastRequestedBindRef = useRef<string | null>(null);
    const lastBoundScopeRef = useRef<string | null>(null);
    const boundSlideIdRef = useRef<string | null>(null);
    const pendingSlideIdRef = useRef<string | null>(null);
    const pendingSlideTimeoutRef = useRef<number | null>(null);
    const {
        isDrawing,
        isErasing,
        eraserWidth,
        strokeColor,
        setStrokeColor,
        strokeWidth,
        setStrokeWidth,
        strokeDash,
        setStrokeDash,
        currentLine,
        setDrawing,
        setErasing,
        setEraserWidth,
        toggleDrawing,
        startLine,
        appendLinePoint,
        appendEraserPoint,
        clearCurrentLine,
        consumeCurrentLine
    } = useControllerStore(
        useShallow((s) => ({
            isDrawing: s.isDrawing,
            isErasing: s.isErasing,
            eraserWidth: s.eraserWidth,
            strokeColor: s.strokeColor,
            setStrokeColor: s.setStrokeColor,
            strokeWidth: s.strokeWidth,
            setStrokeWidth: s.setStrokeWidth,
            strokeDash: s.strokeDash,
            setStrokeDash: s.setStrokeDash,
            currentLine: s.currentLine,
            setDrawing: s.setDrawing,
            setErasing: s.setErasing,
            setEraserWidth: s.setEraserWidth,
            toggleDrawing: s.toggleDrawing,
            startLine: s.startLine,
            appendLinePoint: s.appendLinePoint,
            appendEraserPoint: s.appendEraserPoint,
            clearCurrentLine: s.clearCurrentLine,
            consumeCurrentLine: s.consumeCurrentLine
        }))
    );

    useEffect(() => {
        if (!engine) return;
        return engine.onMessage((data) => {
            if (data.type === 'wall_screens') setScreenReport(data);
            if (data.type === 'device_enrollment') {
                setDeviceEnrollmentId(data.id);
            }
        });
    }, [engine]);

    useEffect(() => {
        const deviceId = deviceEnrollmentId?.trim();
        if (!deviceId) return;
        let cancelled = false;
        Promise.resolve()
            .then(async () => {
                const identity = await getOrCreateDeviceIdentity('controller');
                const signature = await identity.signPayload(deviceId);
                const payload = JSON.stringify({
                    // schema: 'gem://',
                    // kind: 'wall',
                    did: deviceId,
                    sig: signature
                });
                return payload;
            })
            .then((payload) => {
                if (!cancelled) setEnrollmentPayload(payload);
            })
            .catch(() => {
                if (!cancelled) setEnrollmentPayload(null);
            });
        return () => {
            cancelled = true;
        };
    }, [deviceEnrollmentId]);

    useEffect(() => {
        if (!engine) return;
        setHasBindingSignal(false);
        return engine.onSnapshot((snapshot) => {
            // Before the wall's state arrives, the page waits rather than call the wall idle.
            setHasBindingSignal(snapshot.bindingKnown);
            if (!snapshot.bindingKnown) return;
            setStageLayout(snapshot.layout);
            boundSlideIdRef.current = snapshot.binding.slideId ?? null;
            setBinding((prev) => {
                if (
                    prev.bound === snapshot.binding.bound &&
                    prev.projectId === snapshot.binding.projectId &&
                    prev.commitId === snapshot.binding.commitId &&
                    prev.slideId === snapshot.binding.slideId &&
                    prev.customRenderUrl === snapshot.binding.customRenderUrl &&
                    prev.boundSource === snapshot.binding.boundSource
                ) {
                    return prev;
                }
                return snapshot.binding;
            });
            setSlides(snapshot.slides as SlideEntry[]);
            if (snapshot.binding.bound && snapshot.binding.customRenderUrl) {
                setRenderState({
                    hydrationReady: true,
                    customRenderUrl: snapshot.binding.customRenderUrl
                });
            } else if (!snapshot.binding.bound) {
                setRenderState({ hydrationReady: true, customRenderUrl: undefined });
            } else if (snapshot.hasHydration) {
                setRenderState({ hydrationReady: true, customRenderUrl: undefined });
            }
        });
    }, [engine]);

    // Until the wall's state arrives the page says "Connecting to display…": guessing it idle would
    // contradict a Gallery that is presenting (the server answers every controller at once).
    // Hydrate metadata from bus is authoritative for custom render config.
    // Reset readiness when binding changes so we don't flash stale content.
    useEffect(() => {
        setRenderState((prev) => {
            if (!hasBindingSignal) {
                return { hydrationReady: false };
            }

            if (!binding.bound) {
                return { hydrationReady: true, customRenderUrl: undefined };
            }

            if (binding.customRenderUrl) {
                return { hydrationReady: true, customRenderUrl: binding.customRenderUrl };
            }

            // Non-custom controller mode:
            // keep hydrationReady stable across slide changes and normal scope sync.
            // Only force a new hydrate cycle when switching away from custom render.
            if (prev.customRenderUrl) {
                return { hydrationReady: false, customRenderUrl: undefined };
            }
            return prev;
        });
    }, [
        hasBindingSignal,
        binding.bound,
        binding.projectId,
        binding.commitId,
        binding.customRenderUrl
    ]);

    // If bound but hydrate never arrives (network/proxy hiccup), fail open to avoid infinite spinner.
    useEffect(() => {
        if (!hasBindingSignal || !binding.bound || renderState.hydrationReady) return;
        const timeout = window.setTimeout(() => {
            setRenderState((prev) =>
                prev.hydrationReady ? prev : { ...prev, hydrationReady: true }
            );
        }, HYDRATE_TIMEOUT_MS);
        return () => window.clearTimeout(timeout);
    }, [hasBindingSignal, binding.bound, renderState.hydrationReady]);

    useEffect(() => {
        const nextScope =
            binding.bound && binding.projectId && binding.commitId
                ? `${binding.projectId}:${binding.commitId}`
                : null;
        const prevScope = lastBoundScopeRef.current;
        const scopeChanged = prevScope !== nextScope;
        lastBoundScopeRef.current = nextScope;

        if (!binding.bound) {
            setSlides([]);
            setActiveSlideId(null);
            setRequestedSlideId(null);
            setPendingSlideId(null);
            lastRequestedBindRef.current = null;
            return;
        }

        if (scopeChanged) {
            // The engine has already reconciled slides for this binding. Clearing
            // that snapshot here would lose a deduplicated reconnect replay.
            setActiveSlideId(null);
            setRequestedSlideId(binding.slideId ?? null);
            setPendingSlideId(null);
        }

        if (binding.projectId && binding.commitId && binding.slideId) {
            // Keep dedupe signature aligned with authoritative server state.
            // This prevents stale local signatures from blocking legitimate rebinds
            // after another controller has moved the wall.
            lastRequestedBindRef.current = `${binding.projectId}:${binding.commitId}:${binding.slideId}`;
        } else {
            lastRequestedBindRef.current = null;
        }
    }, [binding.bound, binding.projectId, binding.commitId, binding.slideId]);

    useEffect(() => {
        slidesRef.current = slides;
    }, [slides]);
    useEffect(() => {
        pendingSlideIdRef.current = pendingSlideId;
    }, [pendingSlideId]);

    useEffect(() => {
        if (pendingSlideTimeoutRef.current !== null) {
            window.clearTimeout(pendingSlideTimeoutRef.current);
            pendingSlideTimeoutRef.current = null;
        }

        if (!pendingSlideId) return;
        pendingSlideTimeoutRef.current = window.setTimeout(() => {
            setPendingSlideId((current) => (current === pendingSlideId ? null : current));
        }, 4000);

        return () => {
            if (pendingSlideTimeoutRef.current !== null) {
                window.clearTimeout(pendingSlideTimeoutRef.current);
                pendingSlideTimeoutRef.current = null;
            }
        };
    }, [pendingSlideId]);

    const upsertLayerOnSlide = useCallback((slideId: string, nextLayer: LayerWithEditorState) => {
        setSlides((prev) =>
            prev.map((slide) => {
                if (slide.id !== slideId) return slide;
                const existingIndex = slide.layers.findIndex(
                    (l) => l.numericId === nextLayer.numericId
                );
                const nextLayers = [...slide.layers];
                if (existingIndex >= 0) {
                    nextLayers[existingIndex] = nextLayer;
                } else {
                    nextLayers.push(nextLayer);
                }
                return {
                    ...slide,
                    layers: nextLayers,
                    layerCount: nextLayers.length
                };
            })
        );
    }, []);

    const removeLayerFromSlide = useCallback((slideId: string, numericId: number) => {
        setSlides((prev) =>
            prev.map((slide) => {
                if (slide.id !== slideId) return slide;
                const nextLayers = slide.layers.filter((layer) => layer.numericId !== numericId);
                return { ...slide, layers: nextLayers, layerCount: nextLayers.length };
            })
        );
    }, []);

    // HMR rehydrate
    useEffect(() => {
        if (window.__CONTROLLER_RELOADING__) {
            setTimeout(() => {
                engine?.sendJSON({ type: 'rehydrate_please' });
            }, 500);
            window.__CONTROLLER_RELOADING__ = false;
        }
    }, [engine]);

    // Default to first slide
    useEffect(() => {
        if (!activeSlideId && slides.length > 0) {
            setActiveSlideId(slides[0].id);
            setRequestedSlideId(slides[0].id);
        }
    }, [activeSlideId, slides]);

    useEffect(() => {
        const authoritativeSlideId = binding.slideId;
        if (!authoritativeSlideId) return;

        setSlides((prev) => {
            const tempIndex = prev.findIndex((slide) => slide.id === TEMP_BOUND_SLIDE_ID);
            if (tempIndex < 0) return prev;
            if (prev.some((slide) => slide.id === authoritativeSlideId)) {
                // Real slide entry already exists; drop temporary shell.
                return prev.filter((slide) => slide.id !== TEMP_BOUND_SLIDE_ID);
            }

            const next = [...prev];
            next[tempIndex] = { ...next[tempIndex], id: authoritativeSlideId };
            return next;
        });

        setActiveSlideId((prev) => (prev === TEMP_BOUND_SLIDE_ID ? authoritativeSlideId : prev));
        setRequestedSlideId((prev) => (prev === TEMP_BOUND_SLIDE_ID ? authoritativeSlideId : prev));
    }, [binding.slideId]);

    useEffect(() => {
        if (!activeSlideId) return;
        const hasActiveSlide = slides.some((slide) => slide.id === activeSlideId);
        if (hasActiveSlide) return;

        const preferredSlideId =
            (binding.slideId && slides.some((slide) => slide.id === binding.slideId)
                ? binding.slideId
                : null) ??
            slides[0]?.id ??
            null;
        setActiveSlideId(preferredSlideId);
        setRequestedSlideId(preferredSlideId);
    }, [activeSlideId, slides, binding.slideId]);

    useEffect(() => {
        const boundSlideId = binding.slideId;
        if (!boundSlideId) return;
        setActiveSlideId((prev) => (prev === boundSlideId ? prev : boundSlideId));
        setRequestedSlideId((prev) => (prev === boundSlideId ? prev : boundSlideId));
    }, [binding.slideId]);

    useEffect(() => {
        clearCurrentLine();
        eraserGestureRef.current = null;
    }, [activeSlideId, requestedSlideId, binding.slideId, binding.bound, clearCurrentLine]);

    useEffect(() => {
        if (binding.bound) return;
        setDrawing(false);
        setErasing(false);
    }, [binding.bound, setDrawing, setErasing]);

    useEffect(() => {
        if (!pendingSlideId) return;
        if (binding.slideId !== pendingSlideId) return;
        setPendingSlideId(null);
    }, [binding.slideId, pendingSlideId]);

    const activeLayers = useMemo(() => {
        const slide = slides.find((s) => s.id === activeSlideId);
        return migrateLegacyLayers((slide?.layers ?? []) as LayerWithEditorState[]);
    }, [slides, activeSlideId]);

    const sortedLayers = useMemo(
        () => [...activeLayers].sort((a, b) => a.config.zIndex - b.config.zIndex),
        [activeLayers]
    );
    const activeBackground = slides.find((s) => s.id === activeSlideId)?.program;
    const builtIn = activeBackground?.kind === 'builtin' ? activeBackground : undefined;
    const sortedSlides = useMemo(() => [...slides].sort((a, b) => a.order - b.order), [slides]);
    const videoLayers = useMemo(
        () => activeLayers.filter((l) => l.type === 'video'),
        [activeLayers]
    );
    const canDraw = Boolean(engine && binding.bound && activeSlideId);

    const handleSlideSelect = useCallback(
        (slideId: string) => {
            const isAlreadyBound = binding.slideId === slideId;
            const isSelectedSlide = activeSlideId === slideId || requestedSlideId === slideId;
            const isLoadingSlide = pendingSlideId !== null;
            setRequestedSlideId(slideId);

            // Re-click on currently selected slide triggers a refresh bind,
            // but only when no slide change is already in flight.
            if (isSelectedSlide && !isLoadingSlide) {
                setPendingSlideId(slideId);
                if (!engine || !binding.projectId || !binding.commitId) return;
                lastRequestedBindRef.current = null;
                engine.bindSlide(binding.projectId, binding.commitId, slideId);
                return;
            }

            if (isAlreadyBound) {
                setActiveSlideId((prev) => (prev === slideId ? prev : slideId));
                setPendingSlideId(null);
                return;
            }

            setPendingSlideId(slideId);

            if (!engine || !binding.projectId || !binding.commitId) {
                return;
            }

            const bindKey = `${binding.projectId}:${binding.commitId}:${slideId}`;
            if (lastRequestedBindRef.current === bindKey) return;
            lastRequestedBindRef.current = bindKey;
            engine.bindSlide(binding.projectId, binding.commitId, slideId);
        },
        [
            engine,
            binding.slideId,
            binding.projectId,
            binding.commitId,
            activeSlideId,
            requestedSlideId,
            pendingSlideId
        ]
    );

    const handleVideoCommand = useCallback(
        (cmd: 'play' | 'pause' | 'rewind') => {
            if (!engine) return;
            const now = engine.getServerTime();
            for (const layer of videoLayers) {
                if (cmd === 'play') {
                    engine.sendJSON({
                        type: 'video_play',
                        numericId: layer.numericId,
                        issuedAt: now
                    });
                } else if (cmd === 'pause') {
                    engine.sendJSON({
                        type: 'video_pause',
                        numericId: layer.numericId,
                        issuedAt: now
                    });
                } else {
                    engine.sendJSON({
                        type: 'video_seek',
                        numericId: layer.numericId,
                        mediaTime: 0,
                        issuedAt: now
                    });
                }
            }
        },
        [engine, videoLayers]
    );

    const addLineLayer = useCallback(
        (line: number[]) => {
            if (!engine || !activeSlideId || line.length < 6) return;
            const currentSlides = slidesRef.current;
            const targetSlide = currentSlides.find((slide) => slide.id === activeSlideId);
            if (!targetSlide) return;
            const nextLayer = buildLineLayer(
                line,
                strokeColor,
                strokeWidth,
                strokeDash,
                targetSlide.layers
            );
            if (!nextLayer) return;

            upsertLayerOnSlide(activeSlideId, nextLayer);
            engine.sendJSON({
                type: 'upsert_layer',
                origin: 'controller:add_line_layer',
                layer: nextLayer
            });
        },
        [engine, activeSlideId, strokeColor, strokeWidth, strokeDash, upsertLayerOnSlide]
    );

    const startEraserGesture = useCallback(() => {
        if (!activeSlideId) return;
        const slide = slidesRef.current.find((item) => item.id === activeSlideId);
        if (!slide) return;

        eraserGestureRef.current = {
            slideId: activeSlideId,
            targets: slide.layers.flatMap((layer) => {
                if (layer.type !== 'line' || layer.config.locked || !layer.config.visible)
                    return [];
                return [
                    {
                        layer,
                        paths: getLinePaths(layer),
                        radius: eraserWidth / 2 + layer.strokeWidth / 2,
                        changed: false,
                        failed: false
                    }
                ];
            }),
            didProcessBatch: false
        };
    }, [activeSlideId, eraserWidth]);

    const processEraserBatch = useCallback((eraserPath: number[]) => {
        const gesture = eraserGestureRef.current;
        if (!gesture) return;

        const targets = gesture.targets.map((target) => {
            if (target.failed) return target;
            const result = eraseLinePaths(target.paths, eraserPath, target.radius);
            if (result.status === 'failed') return { ...target, failed: true };
            if (result.status === 'changed') {
                return { ...target, paths: result.paths, changed: true };
            }
            return target;
        });
        eraserGestureRef.current = { ...gesture, targets };
    }, []);

    const commitEraserGesture = useCallback(() => {
        const gesture = eraserGestureRef.current;
        eraserGestureRef.current = null;
        if (!gesture || !engine) return;

        for (const target of gesture.targets) {
            if (!target.changed || target.failed || target.layer.type !== 'line') continue;
            if (target.paths.length === 0) {
                removeLayerFromSlide(gesture.slideId, target.layer.numericId);
                engine.sendJSON({
                    type: 'delete_layer',
                    origin: 'controller:erase_line_layer',
                    numericId: target.layer.numericId
                });
                continue;
            }

            const bounds = getLineBounds(target.paths.flat());
            if (!bounds) continue;
            const nextLayer: LayerWithEditorState = {
                ...target.layer,
                config: {
                    ...target.layer.config,
                    cx: Math.round(bounds.cx),
                    cy: Math.round(bounds.cy),
                    width: Math.max(MIN_LAYER_DIMENSION, bounds.width),
                    height: Math.max(MIN_LAYER_DIMENSION, bounds.height)
                },
                line: target.paths.reduce((longest, path) =>
                    path.length > longest.length ? path : longest
                ),
                linePaths: target.paths
            };
            upsertLayerOnSlide(gesture.slideId, nextLayer);
            engine.sendJSON({
                type: 'upsert_layer',
                origin: 'controller:erase_line_layer',
                layer: nextLayer
            });
        }
    }, [engine, removeLayerFromSlide, upsertLayerOnSlide]);

    const getStagePoint = useCallback(
        (e: KonvaEventObject<MouseEvent | TouchEvent>) => {
            const stage = e.target.getStage();
            const point = stage?.getPointerPosition();
            if (!point) return null;
            return {
                x: point.x / stageScaleFactor,
                y: point.y / stageScaleFactor
            };
        },
        [stageScaleFactor]
    );

    const handleDrawStart = useCallback(
        (e: KonvaEventObject<MouseEvent | TouchEvent>) => {
            if (!canDraw || (!isDrawing && !isErasing)) return;
            if (isTouchEvent(e.evt) && e.evt.touches.length >= 2) return;
            const point = getStagePoint(e);
            if (!point) return;
            if (isErasing) startEraserGesture();
            startLine(point.x, point.y);
        },
        [canDraw, isDrawing, isErasing, getStagePoint, startEraserGesture, startLine]
    );

    const handleDrawMove = useCallback(
        (e: KonvaEventObject<MouseEvent | TouchEvent>) => {
            if (!canDraw || (!isDrawing && !isErasing) || currentLine.length < 2) return;
            if (isTouchEvent(e.evt) && e.evt.touches.length >= 2) {
                clearCurrentLine();
                eraserGestureRef.current = null;
                return;
            }
            if (e.evt instanceof MouseEvent && e.evt.buttons !== 1) return;
            const point = getStagePoint(e);
            if (!point) return;
            if (isErasing) {
                const batch = appendEraserPoint(point.x, point.y);
                if (batch) {
                    const gesture = eraserGestureRef.current;
                    if (gesture) {
                        eraserGestureRef.current = { ...gesture, didProcessBatch: true };
                    }
                    processEraserBatch(batch);
                }
            } else {
                appendLinePoint(point.x, point.y);
            }
        },
        [
            canDraw,
            isDrawing,
            isErasing,
            currentLine.length,
            getStagePoint,
            appendLinePoint,
            appendEraserPoint,
            processEraserBatch,
            clearCurrentLine
        ]
    );

    const handleDrawEnd = useCallback(() => {
        if (!canDraw || (!isDrawing && !isErasing)) return;
        const line = consumeCurrentLine();
        if (isDrawing && line.length > 4) {
            addLineLayer(line);
        } else if (isErasing && line.length >= 2) {
            const gesture = eraserGestureRef.current;
            if (gesture && (line.length > 2 || !gesture.didProcessBatch)) {
                processEraserBatch(line);
            }
            commitEraserGesture();
        }
        clearCurrentLine();
    }, [
        canDraw,
        isDrawing,
        isErasing,
        consumeCurrentLine,
        addLineLayer,
        processEraserBatch,
        commitEraserGesture,
        clearCurrentLine
    ]);

    const handleTouchStart = useCallback(
        (e: KonvaEventObject<MouseEvent | TouchEvent>) => {
            if (isTouchEvent(e.evt) && e.evt.touches?.length === 2) {
                lastX.current = e.evt.touches[0].clientX;
                if (stageSlot.current) {
                    stageLastX.current = stageSlot.current.scrollLeft;
                }
                return;
            }
            handleDrawStart(e);
        },
        [handleDrawStart]
    );

    const handleTouchMove = useCallback(
        (e: KonvaEventObject<MouseEvent | TouchEvent>) => {
            e.evt.preventDefault();
            if (isTouchEvent(e.evt) && e.evt.touches.length === 2) {
                if (e.evt.targetTouches && e.evt.targetTouches.length > 1) {
                    const currentX = e.evt.touches[0].screenX;
                    const deltaX = currentX - lastX.current;
                    if (stageSlot.current) {
                        stageSlot.current.scrollLeft = stageLastX.current - deltaX;
                    }
                    return;
                }
            }
            handleDrawMove(e);
        },
        [handleDrawMove]
    );

    const handleTouchEnd = useCallback(
        (e: KonvaEventObject<MouseEvent | TouchEvent>) => {
            if (isTouchEvent(e.evt) && e.evt.touches.length >= 1) return;
            handleDrawEnd();
        },
        [handleDrawEnd]
    );

    const handleStageWheel = useCallback(
        (e: KonvaEventObject<WheelEvent>) => {
            const slot = stageSlot.current;
            if (!slot) return;
            const delta = e.evt.deltaX + e.evt.deltaY;
            if (delta === 0) return;
            e.evt.preventDefault();
            if (isErasing) {
                if (e.evt.deltaY !== 0) {
                    setEraserWidth(adjustEraserWidth(eraserWidth, e.evt.deltaY));
                }
                return;
            }
            slot.scrollLeft += delta;
        },
        [eraserWidth, isErasing, setEraserWidth]
    );

    useLayoutEffect(() => {
        const slot = stageSlotNode;
        if (!slot) return;

        const recomputeScale = () => {
            if (slot.clientHeight <= 0 || slot.clientWidth <= 0) return;
            const { scale, whole } = controllerStageScale(
                { width: slot.clientWidth, height: slot.clientHeight },
                { width: screenWidth * columns, height: screenHeight * rows }
            );
            setWholeWall(whole);
            setStageScaleFactor((prev) => (Math.abs(prev - scale) < 0.0005 ? prev : scale));
        };

        recomputeScale();
        const observer = new ResizeObserver(recomputeScale);
        observer.observe(slot);

        return () => observer.disconnect();
    }, [stageSlotNode, columns, rows, screenWidth, screenHeight]);

    const codeLayer = slides
        .find((s) => s.id === activeSlideId)
        ?.layers.find((l) => l.type === 'web' && l.url.startsWith('vizzy:slide/'));
    const slideController =
        codeLayer?.type === 'web' ? codeLayer.url.slice('vizzy:slide/'.length) : null;
    const slideList = sortedSlides.map(({ id, name }) => ({ id, name }));
    const activeIndex = sortedSlides.findIndex((slide) => slide.id === activeSlideId);
    const refreshingSlide = pendingSlideId !== null && pendingSlideId === binding.slideId;

    // The page's states: centred notices, with the Gallery's side bar actions beside them.
    const notice = (content: React.ReactNode, locked = false) => (
        <div
            className={cn(
                'flex h-full max-h-full min-h-0 w-full overflow-hidden bg-bg text-text',
                gallery && 'fixed inset-0 z-1000!'
            )}
        >
            <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
                {content}
            </div>
            {gallery ? (
                <aside className="w-75 shrink-0 border-l border-line">
                    <ControllerSideBar
                        slides={locked ? slideList : null}
                        activeSlideId={binding.slideId}
                        locked={locked}
                        gallery
                    />
                </aside>
            ) : null}
        </div>
    );
    const busy = (label: string) => (
        <p className="flex items-center gap-3 text-ui text-text-2">
            <CircleNotchIcon className="size-5 animate-spin" />
            {label}
        </p>
    );

    const screens = roomScreens(
        columns,
        rows,
        screenReport?.wallId === wallId ? screenReport : undefined
    );
    const controllerLifecycle = {
        state: {
            phase: takeover
                ? ('takeover-requested' as const)
                : pendingSlideId
                  ? ('switching' as const)
                  : ('ready' as const),
            reason: takeover
                ? 'Another session requested the display'
                : pendingSlideId
                  ? 'Changing slide'
                  : 'Presenting',
            screens
        },
        minimise: embedded ? () => postGalleryControllerAction('minimise') : undefined,
        requestEnd: embedded
            ? () => document.querySelector<HTMLButtonElement>('[data-hold-to-end]')?.focus()
            : undefined
    };
    const recovery = useDeviceRecovery('controller');
    if (recovery) return recovery;
    if (!wallId)
        return notice(
            <>
                <PlugsIcon className="size-8 text-text-3" aria-hidden />
                <h2 className="text-title font-semibold">
                    This controller isn’t linked to a display
                </h2>
                <p className="max-w-md text-body text-text-2">
                    Ask a facility operator to link it to a display.
                </p>
                <p className="font-mono text-ui text-text-3">
                    The address needs ?w=&lt;wallId&gt;.
                </p>
            </>
        );

    if (deviceEnrollmentId)
        return notice(
            <>
                <QrCode
                    value={enrollmentPayload}
                    alt="Enrolment code"
                    width={200}
                    height={200}
                    className="size-50"
                />
                <p className="text-title font-medium">
                    Controller not set up. A facility operator can scan this code to set it up.
                </p>
                <p className="font-mono text-ui text-text-3">{deviceEnrollmentId.slice(0, 8)}</p>
            </>
        );

    if (!renderState.hydrationReady) return notice(busy('Connecting to display…'));

    if (!binding.bound)
        return notice(
            <>
                <MonitorIcon className="size-8 text-text-3" aria-hidden />
                <h2 className="text-title font-semibold">This display is free</h2>
                <p className="max-w-md text-body text-text-2">
                    Choose a project in the Gallery to begin. This controller follows it
                    automatically.
                </p>
            </>
        );

    if (binding.bound && binding.boundSource === 'live')
        return notice(
            <>
                {binding.projectId && binding.commitId && (
                    <div className="hidden min-h-0 w-full flex-1 overflow-hidden rounded-box border border-line has-[iframe]:block">
                        <WorkspaceFrame
                            controller
                            wall={wallId}
                            project={binding.projectId}
                            commit={binding.commitId}
                            entry={
                                'controller/' + (placement?.name ?? slideController ?? 'Project')
                            }
                            slide={placement?.event}
                            actions={{
                                state: {
                                    phase: 'locked-by-studio',
                                    reason: 'Studio controls navigation',
                                    screens
                                },
                                active: binding.slideId ?? '',
                                sequence: placement?.event.sequence ?? 0,
                                slides: sortedSlides.map(({ id, name }) => ({ id, name }))
                            }}
                        />
                    </div>
                )}
                <p className="flex items-center gap-2 text-ui text-text-2">
                    <BroadcastIcon className="size-4" aria-hidden />
                    Someone is presenting from Studio. They choose the slides.
                </p>
            </>,
            true
        );

    if (renderState.customRenderUrl)
        return notice(
            <>
                <ProhibitIcon className="size-8 text-text-3" aria-hidden />
                <h2 className="text-title font-semibold">
                    This project has no slide controls here
                </h2>
                <p className="max-w-md text-body text-text-2">
                    This project draws the display itself, so this controller can’t change its
                    slides. The project owner can add custom controls in the project settings.
                </p>
            </>
        );

    if (binding.bound && slides.length === 0) return notice(busy('Getting the slides…'));

    // The standalone page's Refresh and Hold to end act on its own wall (decision 98). A Gallery's
    // embedded controller, opened with its portal grant, leaves both to its Gallery. Signage is
    // not a presentation to end here: the server refuses it, so Hold to end stays disabled.
    const standaloneActions =
        engine && !gallery && !portalToken
            ? {
                  onRefresh: () => {
                      engine.refreshScreens();
                      toast.message('Refreshing the screens of this display');
                  },
                  onEnd:
                      binding.boundSource === 'signage'
                          ? undefined
                          : () => {
                                engine.endPresentation();
                                toast('Presentation ended');
                            }
              }
            : undefined;
    const sideBar = (
        <ControllerSideBar
            release={
                binding.projectId && binding.commitId
                    ? {
                          project: binding.projectId,
                          commit: binding.commitId,
                          wall: portalToken ? undefined : wallId
                      }
                    : undefined
            }
            slides={slideList}
            activeSlideId={activeSlideId}
            requestedSlideId={requestedSlideId}
            pendingSlideId={pendingSlideId}
            onSelect={handleSlideSelect}
            gallery={gallery}
            standalone={standaloneActions}
            orientation={wide ? 'vertical' : 'horizontal'}
        />
    );
    const wallView = (
        <div className="flex h-full min-h-0 flex-col gap-2 p-3">
            <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-box bg-stage">
                {/* The overview steers a wall wider than the slot; a whole wall needs none. */}
                {wholeWall ? null : (
                    <ViewerSlatePreview
                        stageSlot={stageSlot}
                        stageScaleFactor={stageScaleFactor}
                        background={builtIn}
                        layers={sortedLayers}
                        layout={stageLayout}
                    />
                )}
                <div
                    ref={attachStageSlot}
                    className={cn(
                        'min-h-0 flex-1 overflow-x-auto overflow-y-hidden',
                        wholeWall && 'grid place-items-center'
                    )}
                >
                    <Stage
                        width={columns * screenWidth * stageScaleFactor}
                        height={rows * screenHeight * stageScaleFactor}
                        onMouseDown={handleDrawStart}
                        onMouseMove={handleDrawMove}
                        onMouseUp={handleDrawEnd}
                        onMouseLeave={handleDrawEnd}
                        onWheel={handleStageWheel}
                        onTouchStart={handleTouchStart}
                        onTouchMove={handleTouchMove}
                        onTouchEnd={handleTouchEnd}
                        scaleX={stageScaleFactor}
                        scaleY={stageScaleFactor}
                    >
                        <KonvaLayer>
                            {builtIn ? (
                                <BuiltInStill
                                    background={builtIn}
                                    previewScale={1}
                                    layout={stageLayout}
                                />
                            ) : null}
                            {sortedLayers
                                .filter((layer) => layer.config.visible)
                                .map((layer) => {
                                    if (layer.type === 'image') {
                                        return (
                                            <ReadOnlyMediaLayer
                                                key={`img_${layer.numericId}`}
                                                layer={layer}
                                            />
                                        );
                                    }
                                    if (layer.type === 'video') {
                                        return (
                                            <ReadOnlyMediaLayer
                                                key={`vid_${layer.numericId}`}
                                                layer={layer}
                                            />
                                        );
                                    }
                                    if (layer.type === 'web') {
                                        return (
                                            <ReadOnlyMediaLayer
                                                key={`web_${layer.numericId}`}
                                                layer={layer}
                                            />
                                        );
                                    }
                                    if (layer.type === 'text') {
                                        return (
                                            <ReadOnlyTextLayer
                                                key={`txt_${layer.numericId}`}
                                                layer={layer}
                                            />
                                        );
                                    }
                                    if (layer.type === 'shape') {
                                        const common = {
                                            x: layer.config.cx,
                                            y: layer.config.cy,
                                            rotation: layer.config.rotation,
                                            scaleX: layer.config.scaleX,
                                            scaleY: layer.config.scaleY,
                                            fill: layer.fill,
                                            stroke: layer.strokeColor,
                                            strokeWidth: layer.strokeWidth,
                                            lineCap: 'round' as const,
                                            lineJoin: 'round' as const,
                                            listening: false as const
                                        };
                                        if (layer.shape === 'rectangle') {
                                            return (
                                                <Rect
                                                    key={`shape_${layer.numericId}`}
                                                    {...common}
                                                    width={layer.config.width}
                                                    height={layer.config.height}
                                                    offsetX={layer.config.width / 2}
                                                    offsetY={layer.config.height / 2}
                                                    cornerRadius={layer.cornerRadius}
                                                    dash={layer.strokeDash}
                                                />
                                            );
                                        }
                                        if (layer.shape === 'oval') {
                                            return (
                                                <Ellipse
                                                    key={`shape_${layer.numericId}`}
                                                    {...common}
                                                    radiusX={layer.config.width / 2}
                                                    radiusY={layer.config.height / 2}
                                                    dash={layer.strokeDash}
                                                />
                                            );
                                        }
                                    }
                                    if (layer.type === 'line') {
                                        return (
                                            <KonvaLineSegments
                                                key={`lin_${layer.numericId}`}
                                                layer={layer}
                                                listening={false}
                                            />
                                        );
                                    }
                                    if (layer.type === 'map') {
                                        return (
                                            <Rect
                                                key={`map_${layer.numericId}`}
                                                x={layer.config.cx}
                                                y={layer.config.cy}
                                                width={layer.config.width}
                                                height={layer.config.height}
                                                scaleX={layer.config.scaleX}
                                                scaleY={layer.config.scaleY}
                                                offsetX={layer.config.width / 2}
                                                offsetY={layer.config.height / 2}
                                                rotation={layer.config.rotation}
                                                fill="#1f2937"
                                                stroke="#334155"
                                                strokeWidth={2}
                                                listening={false}
                                            />
                                        );
                                    }
                                    // Fallback placeholder
                                    return (
                                        <Rect
                                            key={`fallback_${layer.numericId}`}
                                            x={layer.config.cx}
                                            y={layer.config.cy}
                                            width={layer.config.width}
                                            height={layer.config.height}
                                            offsetX={layer.config.width / 2}
                                            offsetY={layer.config.height / 2}
                                            rotation={layer.config.rotation}
                                            fill="#555"
                                            listening={false}
                                        />
                                    );
                                })}
                            {isDrawing && currentLine.length > 3 && (
                                <Line
                                    key="new-line"
                                    points={currentLine}
                                    stroke={strokeColor}
                                    strokeWidth={strokeWidth}
                                    dash={strokeDash}
                                    dashEnabled={true}
                                    tension={0.5}
                                    lineCap="round"
                                    lineJoin="round"
                                    listening={false}
                                />
                            )}
                            {isErasing && currentLine.length > 2 ? (
                                <Line
                                    points={currentLine}
                                    stroke="rgba(148, 163, 184, 0.4)"
                                    strokeWidth={eraserWidth}
                                    lineCap="round"
                                    lineJoin="round"
                                    listening={false}
                                />
                            ) : null}
                            {isErasing && currentLine.length >= 2 ? (
                                <Circle
                                    x={currentLine[currentLine.length - 2]}
                                    y={currentLine[currentLine.length - 1]}
                                    radius={eraserWidth / 2}
                                    fill="rgba(255, 255, 255, 0.08)"
                                    stroke="rgba(255, 255, 255, 0.7)"
                                    strokeWidth={2 / stageScaleFactor}
                                    listening={false}
                                />
                            ) : null}
                        </KonvaLayer>
                    </Stage>
                </div>
                <ControllerToolbar
                    floating={wide}
                    isDrawing={isDrawing}
                    isErasing={isErasing}
                    canDraw={canDraw}
                    onToggleDrawing={toggleDrawing}
                    onToggleErasing={() => setErasing(!isErasing)}
                    eraserWidth={eraserWidth}
                    setEraserWidth={setEraserWidth}
                    strokeColor={strokeColor}
                    setStrokeColor={setStrokeColor}
                    strokeWidth={strokeWidth}
                    setStrokeWidth={setStrokeWidth}
                    strokeDash={strokeDash}
                    setStrokeDash={setStrokeDash}
                    hasVideoLayers={videoLayers.length > 0}
                    onVideoCommand={handleVideoCommand}
                />
                {pendingSlideId && (
                    <div className="absolute inset-0 z-50 flex items-center justify-center bg-scrim backdrop-blur-sm">
                        <p className="flex items-center gap-3 rounded-box bg-raised px-5 py-3 text-ui text-text-2 shadow-pop">
                            <CircleNotchIcon className="size-5 animate-spin" />
                            {refreshingSlide ? 'Refreshing slide…' : 'Switching slide…'}
                        </p>
                    </div>
                )}
            </div>
            <nav aria-label="Slides" className="flex shrink-0 items-center justify-center gap-4">
                <Button
                    variant="outline"
                    size="icon-touch-primary"
                    className="rounded-full"
                    aria-label="Previous slide"
                    disabled={activeIndex <= 0 || pendingSlideId !== null}
                    onClick={() => handleSlideSelect(sortedSlides[activeIndex - 1].id)}
                >
                    <CaretLeftIcon />
                </Button>
                <span className="min-w-20 text-center text-title tabular-nums">
                    {activeIndex >= 0 ? activeIndex + 1 : '–'}
                    <span className="text-text-3"> / {sortedSlides.length}</span>
                </span>
                <Button
                    variant="outline"
                    size="icon-touch-primary"
                    className="rounded-full"
                    aria-label="Next slide"
                    disabled={
                        activeIndex < 0 ||
                        activeIndex >= sortedSlides.length - 1 ||
                        pendingSlideId !== null
                    }
                    onClick={() => handleSlideSelect(sortedSlides[activeIndex + 1].id)}
                >
                    <CaretRightIcon />
                </Button>
            </nav>
        </div>
    );

    return (
        <div
            className={cn(
                'flex h-full max-h-full min-h-0 w-full flex-col overflow-hidden bg-bg text-text',
                gallery && 'fixed inset-0 z-1000!'
            )}
        >
            {binding.projectId && binding.commitId && (
                <div
                    className={cn(
                        'relative hidden w-full shrink-0 flex-col has-[iframe]:flex [&>iframe]:min-h-0 [&>iframe]:flex-1',
                        expanded
                            ? 'fixed inset-0 z-[1000002] bg-bg'
                            : 'h-[min(38dvh,22rem)] border-b border-line'
                    )}
                >
                    <WorkspaceFrame
                        controller
                        actions={{
                            ...controllerLifecycle,
                            slides: sortedSlides.map(({ id, name }) => ({ id, name })),
                            active: binding.slideId ?? '',
                            sequence: placement?.event.sequence ?? 0,
                            images:
                                activeSlideId === binding.slideId
                                    ? sortedLayers
                                          .filter((l) => l.type === 'image' && l.config.visible)
                                          .map((l) => ({
                                              id: l.numericId,
                                              width: l.config.width,
                                              height: l.config.height
                                          }))
                                    : [],
                            goTo:
                                engine && binding.boundSource === 'gallery' && !pendingSlideId
                                    ? handleSlideSelect
                                    : undefined
                        }}
                        portalToken={grant?.token}
                        project={binding.projectId}
                        commit={binding.commitId}
                        wall={wallId}
                        key={placement?.event.launchId ?? binding.commitId}
                        slide={placement?.commit === binding.commitId ? placement.event : undefined}
                        entry={'controller/' + (placement?.name ?? slideController ?? 'Project')}
                    />
                    <Button
                        variant="secondary"
                        aria-expanded={expanded}
                        className="absolute bottom-3 left-3 z-10 touch-only:h-touch"
                        onClick={() => setExpanded((v) => !v)}
                    >
                        {expanded ? <ArrowsInSimpleIcon /> : <ArrowsOutSimpleIcon />}
                        {expanded ? 'Show slides' : 'Show project controls full size'}
                    </Button>
                </div>
            )}
            {!gallery && projectName ? (
                <header className="flex h-12 shrink-0 items-center border-b border-line px-4">
                    <h1 className="min-w-0 truncate text-body font-semibold">{projectName}</h1>
                </header>
            ) : null}
            {wide ? (
                <ResizablePanelGroup
                    orientation="horizontal"
                    className="min-h-0 w-full flex-1 overflow-hidden"
                >
                    <ResizablePanel className="min-h-0 overflow-hidden">{wallView}</ResizablePanel>
                    <ResizableHandle />
                    <ResizablePanel
                        defaultSize={300}
                        minSize={200}
                        className="min-h-0 overflow-hidden"
                    >
                        <aside className="h-full border-l border-line">{sideBar}</aside>
                    </ResizablePanel>
                </ResizablePanelGroup>
            ) : (
                <div className="flex min-h-0 w-full flex-1 flex-col overflow-hidden">
                    <div className="min-h-0 flex-1">{wallView}</div>
                    <aside className="shrink-0 border-t border-line">{sideBar}</aside>
                </div>
            )}
        </div>
    );
}
