'use client';

import { TriangleDashedIcon } from '@phosphor-icons/react';
import { DEFAULT_STAGE_LAYOUT, type StageLayout } from '@repo/db/schema';
import { Logo } from '@repo/ui/components/logo';
import { createFileRoute } from '@tanstack/react-router';
import { useEffect, useState, useMemo, useRef } from 'react';

import { useDeviceRecovery } from '~/components/DeviceRecovery';
import { EnrolmentCode } from '~/components/EnrolmentCode';
import { WallNotice } from '~/components/wall/WallNotice';
import { WallSurface } from '~/components/wall/WallSurface';
import { WorkspaceFrame } from '~/components/WorkspaceFrame';
import { useWallFonts } from '~/hooks/useWallFonts';
import { signedFetch } from '~/lib/signedFetch';
import { navigateSlide, type Placement } from '~/lib/slideNavigation';
import type { BuiltInBackground, LayerWithWallComponentState } from '~/lib/types';
import { WallEngine, type Viewport } from '~/lib/wallEngine';

const HYDRATE_FADE_MS = 1000;
const HYDRATE_IFRAME_TIMEOUT_MS = 2000;
const WALL_MEDIA_COOKIE_REFRESH_MS = 60 * 60 * 1000;

type HydrateScopeContext = {
    projectId?: string;
    commitId?: string;
    slideId?: string;
};
type HydrateStagePayload = {
    programPreview?: boolean;
    program?: import('~/lib/types').SlideProgram;
    navigation?: import('~/lib/slideNavigation').Navigation;
    layers: LayerWithWallComponentState[];
    customRenderUrl?: string;
    customRenderCompat: boolean;
    customRenderProxy: boolean;
    layout: StageLayout;
} & HydrateScopeContext;

export const Route = createFileRoute('/wall/')({
    head: () => ({
        meta: [{ title: 'Display screen · Vizzy Studio' }]
    }),
    component: WallApp
});

function WallApp() {
    const [layers, setLayers] = useState<LayerWithWallComponentState[]>([]);
    const [placement, setPlacement] = useState<Placement>();
    const [background, setBackground] = useState<BuiltInBackground>();
    const [previewing, setPreviewing] = useState(false);
    const [workspaceCommit, setWorkspaceCommit] = useState<string>();
    const [projectId, setProjectId] = useState<string>();
    const [customRenderUrl, setCustomRenderUrl] = useState<string | undefined>();
    const [customRenderCompat, setCustomRenderCompat] = useState(false);
    const [customRenderProxy, setCustomRenderProxy] = useState(false);
    const [stageLayout, setStageLayout] = useState<StageLayout>({ ...DEFAULT_STAGE_LAYOUT });
    const { screenWidth, screenHeight } = stageLayout;
    const [physicalViewport, setPhysicalViewport] = useState({
        width: screenWidth,
        height: screenHeight
    });
    const physicalScale = Math.min(
        physicalViewport.width / Math.max(1, screenWidth),
        physicalViewport.height / Math.max(1, screenHeight)
    );
    const [blackOverlayOpacity, setBlackOverlayOpacity] = useState(1);
    const [imageEpoch, setImageEpoch] = useState<number | null>(null);
    const [iframeGateCycle, setIframeGateCycle] = useState(0);
    const [boundProjectId, setBoundProjectId] = useState<string | null>(null);

    const transitionPhaseRef = useRef<'visible' | 'fadingOut' | 'waitingIframes' | 'fadingIn'>(
        'visible'
    );
    const queuedHydrateRef = useRef<HydrateStagePayload | null>(null);
    const fadeTimerRef = useRef<number | null>(null);
    const iframeGateRef = useRef<{
        cycle: number;
        expected: number;
        loadedKeys: Set<string>;
        timeoutId: number | null;
    } | null>(null);
    const stageHydrateRef = useRef<((next: HydrateStagePayload) => void) | null>(null);
    const lastHydrateContextRef = useRef<{ hasContent: boolean } & HydrateScopeContext>({
        hasContent: false
    });
    const [frameabilityByUrl, setFrameabilityByUrl] = useState<
        Record<string, { ok: boolean; reason?: string; fallback?: string }>
    >({});
    const [denial, setDenial] = useState<string | null>(null);
    const [deviceEnrollmentId, setDeviceEnrollmentId] = useState<string | null>(null);
    /** Identify (OPS-19): this screen's number and position, shown over the scene until `until`. */
    const [identify, setIdentify] = useState<{
        screen: number;
        col: number;
        row: number;
        until: number;
    } | null>(null);
    const isClient = typeof window !== 'undefined';
    const searchParams = useMemo(() => {
        if (!isClient) return null;
        return new URLSearchParams(window.location.search);
    }, [isClient]);
    const wallId = useMemo(() => searchParams?.get('w') ?? null, [searchParams]);
    useWallFonts(boundProjectId, wallId);
    const hasMissingParams = useMemo(() => {
        if (!searchParams) return true;
        return !searchParams.has('w') || !searchParams.has('c') || !searchParams.has('r');
    }, [searchParams]);
    const col = useMemo(() => Number.parseInt(searchParams?.get('c') || '0'), [searchParams]);
    const row = useMemo(() => Number.parseInt(searchParams?.get('r') || '0'), [searchParams]);

    useEffect(() => {
        const html = document.documentElement;
        const body = document.body;
        const prevHtmlCursor = html.style.cursor;
        const prevBodyCursor = body.style.cursor;
        html.style.cursor = 'none';
        body.style.cursor = 'none';
        return () => {
            html.style.cursor = prevHtmlCursor;
            body.style.cursor = prevBodyCursor;
        };
    }, []);

    useEffect(() => {
        const updatePhysicalViewport = () =>
            setPhysicalViewport({
                width: Math.max(1, window.innerWidth),
                height: Math.max(1, window.innerHeight)
            });
        updatePhysicalViewport();
        window.addEventListener('resize', updatePhysicalViewport);
        return () => window.removeEventListener('resize', updatePhysicalViewport);
    }, []);

    const myViewport = useMemo<Viewport>(() => {
        return {
            x: col * screenWidth,
            y: row * screenHeight,
            w: screenWidth,
            h: screenHeight
        };
    }, [col, row, screenHeight, screenWidth]);

    // Initialize Engine with this screen's specific physical location
    const engine = useMemo(
        () => (wallId ? WallEngine.getInstance(wallId, myViewport) : null),
        [wallId, myViewport]
    );

    const clearFadeTimer = () => {
        if (fadeTimerRef.current !== null) {
            window.clearTimeout(fadeTimerRef.current);
            fadeTimerRef.current = null;
        }
    };

    const clearIframeGate = () => {
        const gate = iframeGateRef.current;
        if (gate && gate.timeoutId !== null) {
            window.clearTimeout(gate.timeoutId);
        }
        iframeGateRef.current = null;
    };

    const countExpectedGatedResources = (
        nextLayers: LayerWithWallComponentState[],
        nextCustomRenderUrl?: string
    ) => {
        if (nextCustomRenderUrl) return 1;
        return nextLayers.filter(
            (layer) => layer.config.visible && (layer.type === 'web' || layer.type === 'image')
        ).length;
    };

    const hasHydrateContent = (next: HydrateStagePayload) =>
        !!next.program ||
        !!next.customRenderUrl ||
        next.layers.some((layer) => layer.config.visible);

    const shouldFadeHydrate = (next: HydrateStagePayload) => {
        const prev = lastHydrateContextRef.current;
        const nextHasContent = hasHydrateContent(next);

        if (prev.hasContent !== nextHasContent) return true;
        if (!prev.hasContent && !nextHasContent) return false;

        return prev.projectId !== next.projectId || prev.commitId !== next.commitId;
    };

    const applyHydrateContent = (next: HydrateStagePayload) => {
        engine?.clearLayers();
        setImageEpoch(next.navigation?.effectiveAt ?? null);
        setLayers(next.layers);
        setProjectId(next.projectId);
        setPlacement((last) => navigateSlide(last, next));
        setBackground(next.program?.kind === 'builtin' ? next.program : undefined);
        setPreviewing(!!next.programPreview);
        setWorkspaceCommit(next.commitId);
        setBoundProjectId(next.projectId ?? null);
        setCustomRenderUrl(next.customRenderUrl);
        setCustomRenderCompat(next.customRenderCompat);
        setCustomRenderProxy(next.customRenderProxy);
        setStageLayout(next.layout);
        lastHydrateContextRef.current = {
            hasContent: hasHydrateContent(next),
            projectId: next.projectId,
            commitId: next.commitId,
            slideId: next.slideId
        };
    };

    const beginFadeIn = () => {
        clearFadeTimer();
        clearIframeGate();
        transitionPhaseRef.current = 'fadingIn';
        setBlackOverlayOpacity(0);
        fadeTimerRef.current = window.setTimeout(() => {
            transitionPhaseRef.current = 'visible';
            const queued = queuedHydrateRef.current;
            if (!queued) return;
            queuedHydrateRef.current = null;
            stageHydrate(queued);
        }, HYDRATE_FADE_MS);
    };

    const stageHydrate = (next: HydrateStagePayload) => {
        if (transitionPhaseRef.current !== 'visible') {
            queuedHydrateRef.current = next;
            return;
        }

        if (!shouldFadeHydrate(next)) {
            clearFadeTimer();
            clearIframeGate();
            transitionPhaseRef.current = 'visible';
            setBlackOverlayOpacity(0);
            applyHydrateContent(next);
            return;
        }

        transitionPhaseRef.current = 'fadingOut';
        setBlackOverlayOpacity(1);
        clearFadeTimer();
        fadeTimerRef.current = window.setTimeout(() => {
            applyHydrateContent(next);
            const expected = countExpectedGatedResources(next.layers, next.customRenderUrl);
            if (expected <= 0) {
                beginFadeIn();
                return;
            }
            const cycle = Date.now();
            setIframeGateCycle(cycle);
            transitionPhaseRef.current = 'waitingIframes';
            clearIframeGate();
            iframeGateRef.current = {
                cycle,
                expected,
                loadedKeys: new Set(),
                timeoutId: window.setTimeout(() => {
                    beginFadeIn();
                }, HYDRATE_IFRAME_TIMEOUT_MS)
            };
        }, HYDRATE_FADE_MS);
    };
    const markIframeReady = (gateKey: string, cycle: number) => {
        const gate = iframeGateRef.current;
        if (!gate || gate.cycle !== cycle) return;
        gate.loadedKeys.add(gateKey);
        if (gate.loadedKeys.size >= gate.expected) {
            beginFadeIn();
        }
    };

    useEffect(() => {
        stageHydrateRef.current = stageHydrate;
    });

    useEffect(() => {
        if (window.__WALL_RELOADING__) {
            setTimeout(() => {
                engine?.sendJSON({ type: 'rehydrate_please' });
            }, 500);
            window.__WALL_RELOADING__ = false;
        }
    }, [engine]);

    useEffect(() => {
        if (!engine || !wallId) return;
        let refreshTimer: number | null = null;
        let cancelled = false;

        const refreshMediaCookie = () => {
            if (cancelled || engine.waitingForEnrolment) return;
            if (refreshTimer !== null) {
                window.clearTimeout(refreshTimer);
                refreshTimer = null;
            }
            signedFetch(
                '/api/wall/media-cookie',
                { method: 'POST' },
                { deviceKind: 'wall', wallId }
            )
                .then((res) => {
                    if (!res.ok) throw new Error(`Media cookie refresh failed: ${res.status}`);
                })
                .catch((error) => {
                    console.warn('[Wall] Failed to refresh media auth cookie', error);
                })
                .finally(() => {
                    if (!cancelled) {
                        refreshTimer = window.setTimeout(
                            refreshMediaCookie,
                            WALL_MEDIA_COOKIE_REFRESH_MS
                        );
                    }
                });
        };

        const unsubscribe = engine.onReady(refreshMediaCookie);
        return () => {
            cancelled = true;
            unsubscribe();
            if (refreshTimer !== null) window.clearTimeout(refreshTimer);
        };
    }, [engine, wallId]);

    useEffect(() => {
        if (!identify) return;
        const timer = window.setTimeout(() => setIdentify(null), identify.until - Date.now());
        return () => window.clearTimeout(timer);
    }, [identify]);

    useEffect(() => {
        const unsubscribe = engine?.subscribeToLayoutUpdates((data) => {
            if (data.type === 'hydrate') {
                if (!engine.waitingForEnrolment) {
                    setDeviceEnrollmentId(null);
                    setDenial(null);
                }
                stageHydrateRef.current?.({
                    layers: data.layers,
                    programPreview: data.programPreview,
                    program: data.program,
                    navigation: data.navigation,
                    customRenderUrl: data.customRender?.url,
                    customRenderCompat: Boolean(data.customRender?.compat),
                    customRenderProxy: Boolean(data.customRender?.proxy),
                    layout: data.layout ?? { ...DEFAULT_STAGE_LAYOUT },
                    projectId: data.projectId,
                    commitId: data.commitId,
                    slideId: data.slideId
                });
            } else if (data.type === 'upsert_layer') {
                if (!data.layer.config.visible) engine?.removeLayer(data.layer.numericId);
                setLayers((prev) => {
                    const existing = prev.find((l) => l.numericId === data.layer.numericId);
                    const nextLayer =
                        existing?.type === 'video' && data.layer.type === 'video'
                            ? { ...data.layer, playback: existing.playback ?? data.layer.playback }
                            : data.layer;
                    return [...prev.filter((l) => l.numericId !== data.layer.numericId), nextLayer];
                });
            } else if (data.type === 'delete_layer') {
                engine?.removeLayer(data.numericId);
                setLayers((prev) => prev.filter((l) => l.numericId !== data.numericId));
            } else if (data.type === 'auth_denied') {
                setDenial(
                    data.reason === 'wall_assignment_mismatch'
                        ? 'This screen is enrolled on another display. Check the display address in Operations.'
                        : data.reason === 'device_revoked'
                          ? 'This screen was revoked. Contact a facility operator.'
                          : 'Vizzy could not verify this screen. Reload it and check its enrolment in Operations.'
                );
            } else if (data.type === 'device_enrollment') {
                setDenial(null);
                setDeviceEnrollmentId(data.id);
            } else if (data.type === 'identify') {
                const { screen, col, row, until } = data;
                setIdentify(until > Date.now() ? { screen, col, row, until } : null);
                engine?.sendJSON({ type: 'identify_ack', request: data.request });
            } else if (data.type === 'reboot') {
                setBlackOverlayOpacity(1);
                if (data.immediate) window.location.reload();
                else setTimeout(() => window.location.reload(), Math.random() * 1000 + 2000);
            }
        });
        return () => {
            unsubscribe?.();
        };
    }, [engine]);

    useEffect(() => {
        return () => {
            clearFadeTimer();
            clearIframeGate();
        };
    }, []);

    useEffect(() => {
        const urlsToCheck = Array.from(
            new Set(
                layers.flatMap((layer) => {
                    if (
                        layer.type !== 'web' ||
                        layer.proxy === true ||
                        typeof layer.url !== 'string' ||
                        !/^https?:\/\//i.test(layer.url)
                    ) {
                        return [];
                    }
                    return [layer.url.trim()];
                })
            )
        ).filter((url) => frameabilityByUrl[url] === undefined);

        if (urlsToCheck.length === 0) return;

        let cancelled = false;
        for (const url of urlsToCheck) {
            signedFetch(
                `/api/proxy?check=1&url=${encodeURIComponent(url)}`,
                undefined,
                wallId ? { deviceKind: 'wall', wallId } : undefined
            )
                .then((res) => res.json())
                .then((data: { ok?: boolean; reason?: string; fallback?: string }) => {
                    if (cancelled) return;
                    setFrameabilityByUrl((prev) => {
                        if (prev[url] !== undefined) return prev;
                        return {
                            ...prev,
                            [url]: {
                                ok: data.ok === true,
                                reason: data.reason,
                                fallback: data.fallback
                            }
                        };
                    });
                })
                .catch(() => {
                    if (cancelled) return;
                    setFrameabilityByUrl((prev) => {
                        if (prev[url] !== undefined) return prev;
                        return {
                            ...prev,
                            [url]: {
                                ok: false,
                                reason: 'network_error',
                                fallback: '/web-nonet?l=wall'
                            }
                        };
                    });
                });
        }

        return () => {
            cancelled = true;
        };
    }, [layers, frameabilityByUrl, wallId]);

    const recovery = useDeviceRecovery('wall');
    if (recovery) return recovery;
    if (denial)
        return (
            <WallNotice>
                <TriangleDashedIcon size={64} weight="thin" />
                <p className="text-lg">Screen cannot join this display</p>
                <p className="max-w-xl px-6 text-center">{denial}</p>
            </WallNotice>
        );
    if (deviceEnrollmentId) {
        return (
            <WallNotice className="gap-5 px-6 text-neutral-500">
                <TriangleDashedIcon size={56} weight="thin" />
                <p className="text-center text-xl font-medium">
                    This screen hasn't been registered yet
                </p>
                <div className="flex flex-col items-center p-10">
                    <EnrolmentCode
                        key={deviceEnrollmentId}
                        kind="wall"
                        deviceId={deviceEnrollmentId}
                        wall={wallId}
                        width={200}
                        height={200}
                        className="size-50"
                    />
                </div>
            </WallNotice>
        );
    }

    if (isClient && hasMissingParams)
        return (
            <WallNotice>
                <TriangleDashedIcon size={64} weight="thin" />
                <p className="text-lg">This screen hasn't been assigned a position yet</p>
            </WallNotice>
        );

    return (
        <div className="absolute inset-0 z-50 m-0 cursor-none overflow-hidden bg-black">
            <WallSurface
                {...{
                    engine,
                    myViewport,
                    stageLayout,
                    col,
                    row,
                    layers,
                    placement,
                    background,
                    previewing,
                    workspaceCommit,
                    projectId,
                    wallId,
                    customRenderUrl,
                    customRenderCompat,
                    customRenderProxy,
                    physicalViewport,
                    physicalScale,
                    imageEpoch,
                    iframeGateCycle,
                    markIframeReady,
                    frameabilityByUrl
                }}
                Frame={WorkspaceFrame}
            />
            {/* An idle screen still reads as Vizzy's: the logo quietly at its foot (D08). */}
            {!projectId && !customRenderUrl ? (
                <div className="dark pointer-events-none absolute inset-x-0 bottom-[5.2vmin] flex justify-center">
                    <Logo className="h-[4.1vmin] text-on-stage opacity-70" />
                </div>
            ) : null}
            <div
                className="pointer-events-none absolute inset-0 z-1000001 bg-black"
                style={{
                    opacity: blackOverlayOpacity,
                    transition: `opacity ${HYDRATE_FADE_MS}ms linear`
                }}
            />
            {identify ? (
                <output
                    aria-label={`Screen ${identify.screen}, column ${identify.col + 1}, row ${identify.row + 1}`}
                    className="dark pointer-events-none absolute inset-0 z-1000002 flex flex-col items-center justify-center gap-[3vmin] border-[1.5vmin] border-accent bg-black/50 text-on-stage"
                >
                    <span className="font-mono text-[32vmin] leading-none font-semibold">
                        {identify.screen}
                    </span>
                    <span className="text-[5vmin]">
                        Column {identify.col + 1}, row {identify.row + 1}
                    </span>
                </output>
            ) : null}
        </div>
    );
}

// --- VITE HMR DEFENSE STRATEGY ---
if (import.meta.hot) {
    import.meta.hot.dispose(() => {
        if (typeof window !== 'undefined') {
            window.__WALL_RELOADING__ = true;
        }
    });
}
