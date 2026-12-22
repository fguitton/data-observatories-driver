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
import { textBarPlacement, type ScreenRect, type TextBarPlacement } from '~/lib/textBarPlacement';
import { measureDocumentHeight } from '~/lib/textLayerFit';
import { TEXT_BASE_STYLE } from '~/lib/textRenderConfig';

import TextEditorToolbar from './TextEditorToolbar';
import type { TextHydrationState } from './textHydrationState';

/** The caret line or selection inside `input`, on screen; null when the selection is elsewhere. */
function caretRect(input: HTMLElement): ScreenRect | null {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!input.contains(range.commonAncestorContainer)) return null;
    const lines = [...range.getClientRects()].filter((r) => r.height > 0);
    if (lines.length > 0)
        return {
            left: Math.min(...lines.map((r) => r.left)),
            top: Math.min(...lines.map((r) => r.top)),
            right: Math.max(...lines.map((r) => r.right)),
            bottom: Math.max(...lines.map((r) => r.bottom))
        };
    // A caret on an empty line has no text to measure: use the line itself.
    const node = range.startContainer;
    const element =
        node instanceof Element ? (node.childNodes[range.startOffset] ?? node) : node.parentElement;
    const line = element instanceof Element ? element.getBoundingClientRect() : null;
    return line && line.height > 0 ? line : null;
}

/**
 * The text being edited, in place on the slide (S05 text-selected): the document sits over the
 * layer at the stage's scale with the caret in it, and the text bar floats just above the frame,
 * below it, or beside the caret, wherever it stays whole on the visible slide.
 */
export function TextEditor({
    layerId,
    scale,
    onDone,
    onMeasuredHeight,
    hydrationState,
    onRetryHydration
}: {
    layerId: number;
    /** Stage pixels per wall pixel. */
    scale: number;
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

    // The bar follows the frame and the caret: placed again on typing, caret moves, scrolling,
    // zoom and resizing, once per frame.
    const frame = useRef<HTMLDivElement>(null);
    const bar = useRef<HTMLFieldSetElement>(null);
    const [placement, setPlacement] = useState<TextBarPlacement & { x: number; y: number }>();
    useLayoutEffect(() => {
        const element = bar.current;
        const box = frame.current;
        const root = rootRef.current;
        const area = root?.closest('#slate');
        const input = box?.querySelector<HTMLElement>('.editor-input');
        if (!element || !box || !root || !area || !input) return;
        let previous: { side: TextBarPlacement['side']; offset: number } | undefined;
        // The caret relative to the frame, kept while the selection is in the bar's own fields.
        let caretInBox: ScreenRect | undefined;
        const fit = () => {
            // The frame, plus any text running past it before the box grows to fit.
            const boxRect = [input.firstElementChild, input.lastElementChild].reduce<ScreenRect>(
                (all, child) => {
                    const r = child?.getBoundingClientRect();
                    return r && r.height > 0
                        ? {
                              left: Math.min(all.left, r.left),
                              top: Math.min(all.top, r.top),
                              right: Math.max(all.right, r.right),
                              bottom: Math.max(all.bottom, r.bottom)
                          }
                        : all;
                },
                box.getBoundingClientRect()
            );
            const areaRect = area.getBoundingClientRect();
            const visible = {
                left: areaRect.left + area.clientLeft,
                top: areaRect.top + area.clientTop,
                right: areaRect.left + area.clientLeft + area.clientWidth,
                bottom: areaRect.top + area.clientTop + area.clientHeight
            };
            const caret = caretRect(input);
            if (caret)
                caretInBox = {
                    left: caret.left - boxRect.left,
                    top: caret.top - boxRect.top,
                    right: caret.right - boxRect.left,
                    bottom: caret.bottom - boxRect.top
                };
            const line = caretInBox ?? { left: 0, top: 0, right: 0, bottom: 0 };
            const next = textBarPlacement({
                box: boxRect,
                caret: {
                    left: boxRect.left + line.left,
                    top: boxRect.top + line.top,
                    right: boxRect.left + line.right,
                    bottom: boxRect.top + line.bottom
                },
                bar: { width: element.offsetWidth, height: element.offsetHeight },
                area: visible,
                previous
            });
            previous = { side: next.side, offset: next.top - boxRect.top };
            const rootRect = root.getBoundingClientRect();
            const x = Math.round(next.left - rootRect.left);
            const y = Math.round(next.top - rootRect.top);
            setPlacement((old) =>
                old?.x === x &&
                old.y === y &&
                old.side === next.side &&
                old.maxWidth === next.maxWidth
                    ? old
                    : { ...next, x, y }
            );
        };
        let pending = 0;
        const schedule = () => {
            if (!pending)
                pending = requestAnimationFrame(() => {
                    pending = 0;
                    fit();
                });
        };
        fit();
        const resize = new ResizeObserver(schedule);
        resize.observe(element);
        resize.observe(box);
        resize.observe(area);
        area.addEventListener('scroll', schedule, true);
        window.addEventListener('resize', schedule);
        document.addEventListener('selectionchange', schedule);
        const unregister = editor.registerUpdateListener(schedule);
        return () => {
            cancelAnimationFrame(pending);
            resize.disconnect();
            area.removeEventListener('scroll', schedule, true);
            window.removeEventListener('resize', schedule);
            document.removeEventListener('selectionchange', schedule);
            unregister();
        };
    }, [editor, scaleX, scaleY, safeWidth, safeHeight]);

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
                ref={frame}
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
                data-side={placement?.side}
                className={cn(
                    'absolute top-0 left-0 z-10 m-0 flex w-max max-w-[min(48rem,90vw)] items-start gap-1 rounded-lg border-0 bg-panel p-0 shadow-sheet',
                    !placement && 'invisible'
                )}
                style={
                    placement && {
                        left: placement.x,
                        top: placement.y,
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
