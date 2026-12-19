/** A display a loop is set to play on, by name. */
export interface LoopDisplay {
    wallId: string;
    name: string;
}

/** Another loop set to play on one of this loop's displays. */
export interface LoopOverlap {
    wallId: string;
    loopName: string;
}

export interface LoopNotice {
    kind: 'overlap' | 'empty';
    title: string;
    text: string;
}

const list = (names: string[]) =>
    names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '');

/**
 * What the owner should know about where the loop plays (GAL-65, AUT-97), from the displays
 * Operations set it to play on. There are no schedules yet: an overlap is another loop on the same
 * display, and an empty loop is one with no slides that has displays to darken. Operations, not the
 * owner, chooses which loop plays (decision 4).
 */
export function loopNotices(
    draft: readonly unknown[],
    displays: readonly LoopDisplay[],
    overlaps: readonly LoopOverlap[]
): LoopNotice[] {
    const name = (wallId: string) => displays.find((d) => d.wallId === wallId)?.name ?? wallId;
    const notices: LoopNotice[] = overlaps.map(({ wallId, loopName }) => ({
        kind: 'overlap',
        title: 'Overlap',
        text: `${name(wallId)} with ${loopName}. Operations chooses which plays.`
    }));
    if (!draft.length && displays.length)
        notices.push({
            kind: 'empty',
            title: 'Empty loop',
            text: `${list(displays.map((d) => d.name))} would go dark.`
        });
    return notices;
}
