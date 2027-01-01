import type { StageLayout } from '@repo/db/schema';
import type Konva from 'konva';
import { memo, useLayoutEffect, useMemo, useRef } from 'react';
import { Image } from 'react-konva';

import { BACKGROUND_T_SPEED } from '~/lib/backgroundNoise';
import { resolveBackgroundRasterSize } from '~/lib/backgroundRasterBudget';
import { paintBuiltIn } from '~/lib/builtInBackgrounds';
import type { BuiltInBackground } from '~/lib/types';

interface BuiltInStillProps {
    background: BuiltInBackground;
    previewScale: number;
    clock?: { getServerTime(): number } | null;
    layout: StageLayout;
}

/**
 * A still of the slide's built-in background over the whole wall (decision 88): the moment the
 * wall shows when its settings last changed. Non-interactive; clicks pass to the layers.
 */
function BuiltInStillInner({ background, previewScale, layout, clock }: BuiltInStillProps) {
    const image = useRef<Konva.Image>(null);
    const wallWidth = layout.columns * layout.screenWidth;
    const wallHeight = layout.rows * layout.screenHeight;

    const raster = useMemo(() => {
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        return resolveBackgroundRasterSize(wallWidth, wallHeight, previewScale, dpr);
    }, [previewScale, wallHeight, wallWidth]);

    useLayoutEffect(() => {
        const node = image.current;
        if (!node) return;
        const canvas = node.image();
        const key = JSON.stringify(background);
        if (
            canvas instanceof HTMLCanvasElement &&
            raster.width <= canvas.width &&
            raster.height <= canvas.height &&
            canvas.dataset.key === key
        )
            return;
        const offscreen = document.createElement('canvas');
        offscreen.width = raster.width;
        offscreen.height = raster.height;
        offscreen.dataset.key = key;
        const t =
            ((clock?.getServerTime() ?? Date.now()) / 1000) *
            BACKGROUND_T_SPEED *
            background.speedFactor;
        paintBuiltIn(
            offscreen,
            background,
            { col: 0, row: 0, columns: layout.columns, rows: layout.rows, t },
            layout
        );
        node.image(offscreen);
        node.getLayer()?.batchDraw();
    }, [background, clock, layout, raster]);

    return (
        <Image
            ref={image}
            image={undefined}
            width={wallWidth}
            height={wallHeight}
            listening={false}
        />
    );
}

export const BuiltInStill = memo(
    BuiltInStillInner,
    (prev, next) =>
        prev.previewScale === next.previewScale &&
        prev.clock === next.clock &&
        JSON.stringify(prev.layout) === JSON.stringify(next.layout) &&
        JSON.stringify(prev.background) === JSON.stringify(next.background)
);
