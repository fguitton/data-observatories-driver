/** Space kept between the in-place text bar and the edge of the visible slide area, in pixels. */
export const TEXT_BAR_MARGIN = 8;

/**
 * Where the in-place text bar goes sideways so all of it, Done included, stays on the visible
 * slide area instead of running under the inspector (flow review 6). `bar` is where it is drawn
 * now, already moved by `shift`; the result is the new shift and the widest it may be.
 */
export function textBarPlacement(
    bar: { left: number; width: number },
    area: { left: number; right: number },
    shift: number
) {
    const maxWidth = Math.max(0, area.right - area.left - 2 * TEXT_BAR_MARGIN);
    const natural = bar.left - shift;
    const width = Math.min(bar.width, maxWidth);
    const left = Math.max(
        area.left + TEXT_BAR_MARGIN,
        Math.min(natural, area.right - TEXT_BAR_MARGIN - width)
    );
    return { shift: left - natural, maxWidth };
}
