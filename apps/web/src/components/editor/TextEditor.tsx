import { AutoFocusPlugin } from '@lexical/react/LexicalAutoFocusPlugin';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import { RichTextPlugin } from '@lexical/react/LexicalRichTextPlugin';
import { CircleNotchIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
import { cn } from '@repo/ui/lib/utils';
import { $selectAll } from 'lexical';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useEditorStore } from '~/lib/editorStore';
import { textBarPlacement } from '~/lib/textBarPlacement';
import { measureDocumentHeight } from '~/lib/textLayerFit';
import { TEXT_BASE_STYLE } from '~/lib/textRenderConfig';

import TextEditorToolbar from './TextEditorToolbar';
import type { TextHydrationState } from './textHydrationState';

/**
 * The text being edited, in place on the slide (S05 text-selected): the document sits over the
 * layer at the stage's scale with the caret in it, and the text bar floats under the frame, or
 * above it where the slide ends.
 */
export function TextEditor({
    layerId,
    scale,
    barAbove,
    onDone,
    onMeasuredHeight,
    hydrationState,
    onRetryHydration
}: {
    layerId: number;
    /** Stage pixels per wall pixel. */
    scale: number;
    barAbove: boolean;
    onDone: () => void;
    onMeasuredHeight?: (height: number) => void;
    hydrationState: TextHydrationState;
    onRetryHydration: () => void;
}) {
    const rootRef = useRef<HTMLDivElement | null>(null);
    const [editor] = useLexicalComposerContext();
    const fresh = useEditorStore((s) => s.editingTextNew);
    const layerMetrics = useEditorStore(
        useShallow((s) => {
            const layer = s.layers.get(layerId);
            if (!layer || layer.type !== 'text') {
                return { logicalWidth: 800, logicalHeight: 400, scaleX: 1, scaleY: 1, rotation: 0 };
            }
            return {
                logicalWidth: layer.config.width,
                logicalHeight: layer.config.height,
                scaleX: layer.config.scaleX,
                scaleY: layer.config.scaleY,
                rotation: layer.config.rotation
            };
        })
    );
    const { logicalWidth, logicalHeight, rotation } = layerMetrics;
    const safeWidth = Math.max(1, Math.round(logicalWidth));
    const safeHeight = Math.max(1, Math.round(logicalHeight));
    const scaleX = Math.max(0.05, layerMetrics.scaleX) * scale;
    const scaleY = Math.max(0.05, layerMetrics.scaleY) * scale;

    useEffect(() => {
        if (!rootRef.current) return;
        const editorInput = rootRef.current.querySelector('.editor-input') as HTMLElement | null;
        if (!editorInput) return;

        const notify = () => {
            onMeasuredHeight?.(Math.max(40, measureDocumentHeight(editorInput)));
        };

        notify();
        // Two triggers, because neither covers the other: the input is stretched
        // to the box, so typing never resizes it and the observer stays silent,
        // while a box that changes width reflows the document without an edit.
        const unregisterUpdates = editor.registerUpdateListener(() => notify());
        const ro = new ResizeObserver(() => notify());
        ro.observe(editorInput);
        return () => {
            unregisterUpdates();
            ro.disconnect();
        };
    }, [editor, onMeasuredHeight, safeWidth, safeHeight]);

    // The bar starts under the text, then moves sideways to stay whole on the visible slide.
    const bar = useRef<HTMLFieldSetElement>(null);
    const [placement, setPlacement] = useState<{ shift: number; maxWidth: number }>();
    useLayoutEffect(() => {
        const element = bar.current;
        const area = element?.closest('#slate');
        if (!element || !area) return;
        let shift = 0;
        const fit = () => {
            const next = textBarPlacement(
                element.getBoundingClientRect(),
                area.getBoundingClientRect(),
                shift
            );
            shift = next.shift;
            setPlacement((old) =>
                old?.shift === next.shift && old.maxWidth === next.maxWidth ? old : next
            );
        };
        fit();
        const resize = new ResizeObserver(fit);
        resize.observe(element);
        resize.observe(area);
        area.addEventListener('scroll', fit, true);
        return () => {
            resize.disconnect();
            area.removeEventListener('scroll', fit, true);
        };
    }, [scaleX, scaleY, safeWidth, safeHeight, barAbove]);

    const isSynced = hydrationState === 'synced';
    // A text just placed opens with its placeholder selected, so the first key replaces it.
    useEffect(() => {
        if (!isSynced || !fresh) return;
        editor.update(() => $selectAll());
        useEditorStore.setState({ editingTextNew: false });
    }, [editor, fresh, isSynced]);

    return (
        <div
            ref={rootRef}
            className="relative"
            style={{ width: safeWidth * scaleX, height: safeHeight * scaleY }}
        >
            <div
                className="absolute inset-0 outline-2 outline-offset-2 outline-accent"
                style={{ transform: `rotate(${rotation}deg)` }}
            >
                <div
                    style={{
                        width: `${safeWidth}px`,
                        height: `${safeHeight}px`,
                        transform: `scale(${scaleX}, ${scaleY})`,
                        transformOrigin: 'top left'
                    }}
                >
                    <RichTextPlugin
                        contentEditable={
                            <ContentEditable
                                aria-label="Text"
                                className="editor-input h-full w-full outline-none"
                                style={{
                                    ...TEXT_BASE_STYLE
                                }}
                            />
                        }
                        ErrorBoundary={LexicalErrorBoundary}
                    />
                    {/* Focusing before sync would place the caret in content
                        that is about to be replaced. */}
                    {isSynced ? <AutoFocusPlugin /> : null}
                </div>
                {!isSynced && (
                    <div
                        className="absolute inset-0 z-10 flex items-center justify-center bg-black/70 text-sm text-white"
                        aria-live="polite"
                        aria-busy={hydrationState === 'connecting'}
                    >
                        {hydrationState === 'error' ? (
                            <div className="flex flex-col items-center gap-3">
                                <span>Text could not be loaded.</span>
                                <button
                                    type="button"
                                    onClick={onRetryHydration}
                                    className="rounded-md border border-white/30 px-3 py-1 text-xs hover:bg-white/10"
                                >
                                    Try again
                                </button>
                            </div>
                        ) : (
                            <div className="flex items-center gap-2">
                                <CircleNotchIcon className="size-4 animate-spin" />
                                <span>Loading text…</span>
                            </div>
                        )}
                    </div>
                )}
            </div>
            <fieldset
                ref={bar}
                aria-label="Text formatting"
                className={cn(
                    'absolute left-0 z-10 m-0 flex w-max max-w-[min(48rem,90vw)] items-start gap-1 rounded-lg border-0 bg-panel p-0 shadow-sheet',
                    barAbove ? 'bottom-full mb-4' : 'top-full mt-4'
                )}
                style={
                    placement && {
                        translate: placement.shift + 'px',
                        maxWidth: `min(48rem, 90vw, ${placement.maxWidth}px)`
                    }
                }
            >
                {/* Formatting an unsynced document would be lost on hydrate. */}
                <div
                    className={isSynced ? 'min-w-0' : 'pointer-events-none min-w-0 opacity-50'}
                    aria-disabled={!isSynced}
                >
                    <TextEditorToolbar />
                </div>
                <Button size="sm" className="m-1 shrink-0" onClick={onDone}>
                    Done
                </Button>
            </fieldset>
        </div>
    );
}
