import { wallsQueryOptions } from '../server/walls.queries';
import { getBrowserQueryClient } from './queryClient';

/**
 * A display's connected screens as the bus reports them, on every gateway, into the shared walls
 * list: Studio counts the screens joining as it goes live (AUT-43).
 */
export function applyWallScreenCount(data: { wallId: string; connectedNodes: number }) {
    getBrowserQueryClient().setQueryData(wallsQueryOptions().queryKey, (walls) =>
        walls?.map((wall) =>
            wall.wallId === data.wallId ? { ...wall, connectedNodes: data.connectedNodes } : wall
        )
    );
}

/** "3 of 6 screens connected", counted against the display's screen positions (AUT-43). */
export function screensConnected(
    connectedNodes: number | undefined,
    layout: { columns: number; rows: number } | null | undefined
) {
    if (!layout) return null;
    const total = layout.columns * layout.rows;
    const connected = Math.min(connectedNodes ?? 0, total);
    return { connected, total, text: `${connected} of ${total} screens connected` };
}
