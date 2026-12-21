import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';

import { WallSurface } from '~/components/wall/WallSurface';
import type { WorkspaceFrame } from '~/components/WorkspaceFrame';
import type { CaptureScene } from '~/lib/capture';
import { navigateSlide } from '~/lib/slideNavigation';
import { WallEngine } from '~/lib/wallEngine';

import '../styles.css';

declare global {
    interface Window {
        renderStill: (scene: CaptureScene, col: number, row: number) => Promise<void>;
    }
}
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
window.renderStill = async (scene, col, row) => {
    const { layout, project, commit, slide, layers, program, now, elapsed } = scene;
    const { screenWidth: w, screenHeight: h } = layout;
    const viewport = { x: col * w, y: row * h, w, h };
    const engine = WallEngine.forCapture(viewport, now);
    const epoch = now - elapsed;
    const placement = navigateSlide(undefined, {
        slideId: slide,
        commitId: commit,
        program,
        navigation: { launchId: commit, sequence: 1, effectiveAt: epoch }
    });
    const pending = new Set(
        layers
            .filter((l) => l.config.visible && (l.type === 'web' || l.type === 'image'))
            .map((l) => (l.type === 'image' ? 'img:' : 'web:') + l.numericId)
    );
    const mounted = new Set<HTMLIFrameElement>();
    let failure = false;
    function Program({ entry, context, visibility, ready }: ComponentProps<typeof WorkspaceFrame>) {
        const bundle = scene.entries[entry];
        if (!bundle) {
            if (entry !== 'application/Project') throw Error('Missing screen program');
            return <></>;
        }
        return (
            <iframe
                ref={(el) => {
                    if (el) mounted.add(el);
                }}
                title={entry}
                sandbox="allow-scripts"
                className="block h-full w-full border-0 bg-transparent"
                src="/workspace-host.html"
                onLoad={(e) => {
                    const el = e.currentTarget;
                    const channel = new MessageChannel();
                    const port = channel.port1;
                    port.onmessage = async ({ data: m }) => {
                        if (!m) return;
                        if (m.type === 'studio_ready') {
                            visibility?.ready();
                            ready?.();
                            mounted.delete(el);
                            return;
                        }
                        if (m.type === 'follow_public') {
                            port.postMessage({
                                type: 'workspace_public',
                                generation: commit,
                                sequence: scene.data?.sequence ?? 1,
                                value: scene.data?.value ?? null,
                                updated: scene.data?.updated ?? 0,
                                clockOffset: 0
                            });
                            return;
                        }
                        if (m.type === 'read_clock') {
                            port.postMessage({ type: 'workspace_clock', clockOffset: 0 });
                            return;
                        }
                        if (typeof m.id !== 'string') return;
                        try {
                            let result: unknown;
                            if (m.name === '#public') result = scene.data?.value ?? null;
                            else if (m.name === '#presentation')
                                result = {
                                    slides: scene.slides,
                                    active: slide,
                                    sequence: 1,
                                    canNavigate: false,
                                    canZoom: false,
                                    images: [],
                                    preview: true
                                };
                            else if (
                                ['#asset', '#assetPart', '#assetInfo', '#assetTile'].includes(
                                    m.name
                                )
                            ) {
                                const response = await fetch('/capture-asset', {
                                    method: 'POST',
                                    body: JSON.stringify({ name: m.name, input: m.input })
                                });
                                if (!response.ok) throw Error('Missing asset');
                                result = await response.json();
                            } else throw Error('Offline preview');
                            port.postMessage({ id: m.id, result });
                        } catch {
                            failure = true;
                            port.postMessage({ id: m.id, error: 'Unavailable in a still' });
                        }
                    };
                    el.contentWindow!.postMessage(
                        {
                            code: bundle.code,
                            context: {
                                ...context,
                                slide: placement?.event,
                                visibility: visibility?.current,
                                parameters: {
                                    ...bundle.defaults,
                                    ...(context?.parameters as object)
                                }
                            }
                        },
                        '*',
                        [channel.port2]
                    );
                }}
            />
        );
    }
    for (const font of scene.fonts) {
        const face = new FontFace(font.name, 'url(' + JSON.stringify(font.url) + ')');
        document.fonts.add(await face.load());
    }
    createRoot(document.getElementById('root')!).render(
        <WallSurface
            capture
            Frame={Program}
            engine={engine}
            myViewport={viewport}
            stageLayout={layout}
            col={col}
            row={row}
            layers={layers}
            placement={placement}
            background={program?.kind === 'builtin' ? program : undefined}
            workspaceCommit={commit}
            projectId={project}
            wallId="capture"
            physicalViewport={{ width: w, height: h }}
            physicalScale={1}
            imageEpoch={epoch}
            markIframeReady={(key) => pending.delete(key)}
        />
    );
    await frame();
    await frame();
    await frame();
    await Promise.all(
        Array.from(document.querySelectorAll('video'), async (video) => {
            video.pause();
            while (video.readyState < 2 && !video.error) await frame();
            if (video.error) throw Error('Cannot decode video');
            const start = Number(video.dataset.captureStart) || 0;
            const target = start + (video.dataset.capturePlaying === 'true' ? elapsed / 1000 : 0);
            video.currentTime = video.loop
                ? target % video.duration
                : Math.min(target, video.duration);
            while (video.seeking || video.readyState < 2) await frame();
        })
    );
    while (
        pending.size ||
        mounted.size ||
        Array.from(document.querySelectorAll('[data-map-ready="false"]')).some(
            (el) => el.parentElement?.style.opacity !== '0'
        )
    )
        await frame();
    if (failure) throw Error('Program requires unavailable data');
    await document.fonts.ready;
    await Promise.all(Array.from(document.images, (img) => img.decode()));
    await frame();
    await frame();
};
