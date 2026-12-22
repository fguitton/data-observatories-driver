import type { WallGeometry } from '@repo/ui/components/wall-glyph';

export const DEFAULT_SCREEN = { screenWidth: 1920, screenHeight: 1080 };

/** Shared by Operations and diagnostic snapshots. Omit configuration metadata. */
export function wallGeometry(wall: {
    layoutTemplate?: WallGeometry | null;
    observedLayout?: { columns: number; rows: number } | null;
}): WallGeometry | null {
    if (wall.layoutTemplate) {
        const { columns, rows, screenWidth, screenHeight } = wall.layoutTemplate;
        return { columns, rows, screenWidth, screenHeight };
    }
    if (!wall.observedLayout) return null;
    const { columns, rows } = wall.observedLayout;
    return { columns, rows, ...DEFAULT_SCREEN };
}

export function observedGrid(screens: readonly { col: number; row: number }[]) {
    if (!screens.length) return null;
    return screens.reduce(
        (grid, { col, row }) => ({
            columns: Math.max(grid.columns, col + 1),
            rows: Math.max(grid.rows, row + 1)
        }),
        { columns: 0, rows: 0 }
    );
}
