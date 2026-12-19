'use client';

import { useCallback, useEffect, useRef } from 'react';

import { useEditorStore } from '~/lib/editorStore';
import { growTextLayer } from '~/lib/textLayerFit';

import { CollaborativeEditor } from './CollaborativeEditor';

/** Room the text bar needs under the frame, in screen pixels; with less it goes above. */
const BAR_ROOM = 72;

/**
 * The text layer being edited, on the slide itself (S05 text-selected) rather than in a dialog.
 * Esc, Done or a press elsewhere on the slide ends editing.
 */
export function TextEditorInPlace({
    scale
}: {
    /** Stage pixels per wall pixel. */ scale: number;
}) {
    const scope = useEditorStore(
        (s) => `${s.projectId}/${s.commitId}/${s.activeSlideId}/${s.editingTextLayerId}`
    );
    const layerId = useEditorStore((s) => s.editingTextLayerId);
    if (layerId === null) return null;
    return <EditingText key={scope} layerId={layerId} scale={scale} />;
}

function EditingText({ layerId, scale }: { layerId: number; scale: number }) {
    const box = useRef<HTMLDialogElement>(null);
    const config = useEditorStore((s) => s.layers.get(layerId)?.config);
    const wallHeight = useEditorStore((s) => s.stageLayout.rows * s.stageLayout.screenHeight);
    const latestMeasuredHeightRef = useRef<number | null>(null);
    const openSyncDoneRef = useRef(false);
    const stop = useCallback(() => {
        if (latestMeasuredHeightRef.current !== null)
            growTextLayer(layerId, latestMeasuredHeightRef.current, 'editor:text_editor_close');
        useEditorStore.getState().stopTextEditing();
    }, [layerId]);

    useEffect(() => {
        // A press on the slide outside the text ends editing; menus and pickers the text bar
        // opens sit outside the slide, so using them keeps it open.
        const slide = box.current?.closest('#slate');
        if (!slide) return;
        const press = (event: Event) => {
            if (!box.current?.contains(event.target as Node)) stop();
        };
        slide.addEventListener('pointerdown', press, true);
        return () => slide.removeEventListener('pointerdown', press, true);
    }, [stop]);

    if (!config) return null;
    const width = config.width * (config.scaleX ?? 1);
    const height = config.height * (config.scaleY ?? 1);
    const barAbove = (config.cy + height / 2) * scale + BAR_ROOM > wallHeight * scale;
    return (
        <dialog
            ref={box}
            open
            aria-label="Edit text"
            className="absolute z-30 m-0 border-0 bg-transparent p-0 text-text"
            style={{ left: (config.cx - width / 2) * scale, top: (config.cy - height / 2) * scale }}
            onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                event.stopPropagation();
                stop();
            }}
        >
            <CollaborativeEditor
                layerId={layerId}
                scale={scale}
                barAbove={barAbove}
                onDone={stop}
                onMeasuredHeight={(measured) => {
                    latestMeasuredHeightRef.current = measured;
                    if (!openSyncDoneRef.current) {
                        growTextLayer(layerId, measured, 'editor:text_editor_open');
                        openSyncDoneRef.current = true;
                    }
                }}
            />
        </dialog>
    );
}
