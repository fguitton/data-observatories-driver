/** Space kept between the in-place text bar and the edge of the visible slide area, in pixels. */
export const TEXT_BAR_MARGIN = 8;
/** Space kept between the text bar and the text it formats, in pixels. */
export const TEXT_BAR_GAP = 12;

/** A rectangle in screen pixels, as `getBoundingClientRect` gives it. */
export type ScreenRect = { left: number; top: number; right: number; bottom: number };

/**
 * Where the bar sits: just above or below the text box, or, when the box leaves no room on the
 * visible slide, just above or below the caret line or selection inside it.
 */
export type TextBarSide = 'above-box' | 'below-box' | 'above-caret' | 'below-caret';

export type TextBarPlacement = {
    side: TextBarSide;
    /** The bar's top left corner, in screen pixels. */
    left: number;
    top: number;
    /** The widest the bar may be. */
    maxWidth: number;
};

/**
 * Where the in-place text bar goes, so it stays whole on the visible slide area and never covers
 * the caret line or the selected text. It prefers just above the text box and flips below it;
 * a box too tall for either puts the bar next to the caret instead. The previous placement is
 * kept while it still works, so typing and scrolling do not make the bar jump between sides.
 *
 * `area` is the visible slide area (the stage viewport, under the overview and between the side
 * panels), `box` the text box and `caret` the caret line or selection, all on screen; `bar` is
 * the bar's size as drawn. `previous.offset` is the previous top less the box's top.
 */
export function textBarPlacement({
    box,
    caret,
    bar,
    area,
    previous
}: {
    box: ScreenRect;
    caret: ScreenRect;
    bar: { width: number; height: number };
    area: ScreenRect;
    previous?: { side: TextBarSide; offset: number };
}): TextBarPlacement {
    const maxWidth = Math.max(0, area.right - area.left - 2 * TEXT_BAR_MARGIN);
    const width = Math.min(bar.width, maxWidth);
    const { height } = bar;
    const top = area.top + TEXT_BAR_MARGIN;
    const bottom = area.bottom - TEXT_BAR_MARGIN;
    const fits = (y: number) => y >= top && y + height <= bottom;
    const clearOfCaret = (y: number) => y + height <= caret.top || y >= caret.bottom;

    const candidates: [TextBarSide, number][] = [
        ['above-box', box.top - TEXT_BAR_GAP - height],
        ['below-box', box.bottom + TEXT_BAR_GAP],
        ['above-caret', caret.top - TEXT_BAR_GAP - height],
        ['below-caret', caret.bottom + TEXT_BAR_GAP]
    ];
    let kept: [TextBarSide, number] | undefined;
    if (previous?.side === 'above-caret' || previous?.side === 'below-caret') {
        // Next to the caret, the bar stays put relative to the box while the caret moves through
        // nearby lines on its own side, instead of following every keystroke.
        const y = box.top + previous.offset;
        const reach = TEXT_BAR_GAP + 3 * Math.max(16, caret.bottom - caret.top);
        const near =
            previous.side === 'above-caret'
                ? y + height <= caret.top && caret.top - (y + height) <= reach
                : y >= caret.bottom && y - caret.bottom <= reach;
        if (near) kept = [previous.side, y];
    } else kept = candidates.find(([side]) => side === previous?.side);
    const chosen = [kept, ...candidates].find((c) => c && fits(c[1]) && clearOfCaret(c[1]));

    let side: TextBarSide;
    let y: number;
    if (chosen) [side, y] = chosen;
    else {
        // Nowhere fits whole: take the roomier side of the caret and stay on the slide.
        const roomAbove = caret.top - top;
        const roomBelow = bottom - caret.bottom;
        side = roomAbove >= roomBelow ? 'above-caret' : 'below-caret';
        y =
            side === 'above-caret'
                ? caret.top - TEXT_BAR_GAP - height
                : caret.bottom + TEXT_BAR_GAP;
        y = Math.max(top, Math.min(y, bottom - height));
    }

    // Beside the box it lines up with the box's left edge; beside the caret it centres on the
    // caret unless the box starts further right, so a wide box keeps the bar near the typing.
    const anchor =
        side === 'above-box' || side === 'below-box'
            ? box.left
            : Math.max(box.left, (caret.left + caret.right) / 2 - width / 2);
    const left = Math.max(
        area.left + TEXT_BAR_MARGIN,
        Math.min(anchor, area.right - TEXT_BAR_MARGIN - width)
    );
    return { side, left, top: y, maxWidth };
}
