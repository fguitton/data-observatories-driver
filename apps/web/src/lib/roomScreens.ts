import type { PresentationState } from '@dsi-icl/vizzy-sdk';
type Position = { c: number; r: number };
export function roomScreens(
    columns: number,
    rows: number,
    report?: { complete: boolean; online: Position[] }
): PresentationState['screens'] {
    const total = columns * rows;
    const slots = new Set<number>();
    for (const { c, r } of report?.online ?? [])
        if (c >= 0 && r >= 0 && c < columns && r < rows) slots.add(r * columns + c);
    const offline: Position[] = [];
    if (report?.complete)
        for (let index = 0; index < total; index++)
            if (!slots.has(index))
                offline.push({ c: index % columns, r: Math.floor(index / columns) });
    return { online: slots.size, total, offline, complete: !!report?.complete };
}
