import { expect, test } from 'bun:test';

import {
    TEXT_BAR_GAP,
    TEXT_BAR_MARGIN,
    textBarPlacement,
    type ScreenRect
} from '../../src/lib/textBarPlacement';

// The visible slide area: under the overview strip, between the slide list and the inspector.
const area: ScreenRect = { left: 140, top: 300, right: 1240, bottom: 860 };
const bar = { width: 760, height: 90 };

function rect(left: number, top: number, width: number, height: number): ScreenRect {
    return { left, top, right: left + width, bottom: top + height };
}

function overlaps(a: ScreenRect, b: ScreenRect) {
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function drawn(place: { left: number; top: number }) {
    return rect(place.left, place.top, bar.width, bar.height);
}

function inside(inner: ScreenRect, outer: ScreenRect) {
    return (
        inner.left >= outer.left + TEXT_BAR_MARGIN &&
        inner.right <= outer.right - TEXT_BAR_MARGIN &&
        inner.top >= outer.top + TEXT_BAR_MARGIN &&
        inner.bottom <= outer.bottom - TEXT_BAR_MARGIN
    );
}

test('the bar sits just above a text box with room above it, lined up with its left edge', () => {
    const box = rect(300, 600, 400, 120);
    const place = textBarPlacement({ box, caret: rect(310, 610, 2, 40), bar, area });
    expect(place.side).toBe('above-box');
    expect(place.top).toBe(600 - TEXT_BAR_GAP - bar.height);
    expect(place.left).toBe(300);
    expect(overlaps(drawn(place), box)).toBe(false);
});

test('text near the top of the visible slide puts the bar below the box', () => {
    const box = rect(300, 330, 400, 120);
    const place = textBarPlacement({ box, caret: rect(310, 340, 2, 40), bar, area });
    expect(place.side).toBe('below-box');
    expect(place.top).toBe(450 + TEXT_BAR_GAP);
    expect(inside(drawn(place), area)).toBe(true);
});

test('text near the bottom of the visible slide keeps the bar above the box', () => {
    const box = rect(300, 720, 400, 130);
    const place = textBarPlacement({ box, caret: rect(310, 800, 2, 40), bar, area });
    expect(place.side).toBe('above-box');
    expect(inside(drawn(place), area)).toBe(true);
    expect(overlaps(drawn(place), box)).toBe(false);
});

test('text partly above the visible slide, with room below, gets the bar below', () => {
    const box = rect(300, 200, 400, 300);
    const place = textBarPlacement({ box, caret: rect(310, 420, 2, 40), bar, area });
    expect(place.side).toBe('below-box');
    expect(inside(drawn(place), area)).toBe(true);
});

test('text at the left edge clamps the bar onto the slide', () => {
    const box = rect(40, 600, 300, 120);
    const place = textBarPlacement({ box, caret: rect(50, 610, 2, 40), bar, area });
    expect(place.left).toBe(area.left + TEXT_BAR_MARGIN);
    expect(inside(drawn(place), area)).toBe(true);
});

test('text at the right edge moves the bar left so Done stays on the slide', () => {
    const box = rect(1000, 600, 400, 120);
    const place = textBarPlacement({ box, caret: rect(1010, 610, 2, 40), bar, area });
    expect(place.left + bar.width).toBe(area.right - TEXT_BAR_MARGIN);
    expect(inside(drawn(place), area)).toBe(true);
});

test('a slide narrower than the bar limits its width and keeps its left edge on the slide', () => {
    const narrow = rect(140, 300, 500, 560);
    const place = textBarPlacement({
        box: rect(200, 600, 300, 120),
        caret: rect(210, 610, 2, 40),
        bar,
        area: narrow
    });
    expect(place.maxWidth).toBe(500 - 2 * TEXT_BAR_MARGIN);
    expect(place.left).toBe(140 + TEXT_BAR_MARGIN);
});

test('a text box taller than the slide puts the bar beside the caret line, not over it', () => {
    // The box fills the whole visible slide and beyond (large type), so neither side has room.
    const box = rect(200, 250, 1000, 800);
    const caret = rect(700, 320, 2, 160);
    const place = textBarPlacement({ box, caret, bar, area });
    expect(place.side).toBe('below-caret');
    expect(place.top).toBe(caret.bottom + TEXT_BAR_GAP);
    expect(overlaps(drawn(place), caret)).toBe(false);
    expect(inside(drawn(place), area)).toBe(true);
    // Centred on the caret rather than the far-left start of the box.
    expect(place.left).toBe(701 - bar.width / 2);
});

test('the caret on a later line of a tall box puts the bar above that line', () => {
    const box = rect(200, 250, 1000, 800);
    const caret = rect(400, 700, 2, 140);
    const place = textBarPlacement({ box, caret, bar, area });
    expect(place.side).toBe('above-caret');
    expect(place.top + bar.height).toBe(caret.top - TEXT_BAR_GAP);
    expect(inside(drawn(place), area)).toBe(true);
});

test('a selection across lines is never covered', () => {
    const box = rect(200, 250, 1000, 800);
    const selection = rect(300, 400, 600, 300);
    const place = textBarPlacement({ box, caret: selection, bar, area });
    expect(overlaps(drawn(place), selection)).toBe(false);
    expect(inside(drawn(place), area)).toBe(true);
});

test('a slide with no room either side of the caret keeps the bar on the slide', () => {
    const short = rect(140, 300, 1100, 200);
    const caret = rect(400, 360, 2, 80);
    const place = textBarPlacement({ box: rect(200, 250, 1000, 800), caret, bar, area: short });
    expect(place.top).toBeGreaterThanOrEqual(short.top + TEXT_BAR_MARGIN);
    expect(place.top + bar.height).toBeLessThanOrEqual(short.bottom - TEXT_BAR_MARGIN);
});

test('a bar placed below keeps that side while it still fits, and follows the box as it grows', () => {
    const box = rect(300, 330, 400, 120);
    const first = textBarPlacement({ box, caret: rect(310, 340, 2, 40), bar, area });
    expect(first.side).toBe('below-box');
    // Scrolled so that above would now fit as well: the bar does not jump across.
    const moved = rect(300, 500, 400, 120);
    const second = textBarPlacement({
        box: moved,
        caret: rect(310, 510, 2, 40),
        bar,
        area,
        previous: { side: first.side, offset: first.top - box.top }
    });
    expect(second.side).toBe('below-box');
    // Typing a new line grows the box; the bar moves down with it.
    const grown = rect(300, 500, 400, 160);
    const third = textBarPlacement({
        box: grown,
        caret: rect(310, 610, 2, 40),
        bar,
        area,
        previous: { side: second.side, offset: second.top - moved.top }
    });
    expect(third.top).toBe(660 + TEXT_BAR_GAP);
});

test('beside the caret, the bar stays put while the caret moves along nearby lines', () => {
    const box = rect(200, 250, 1000, 800);
    const first = textBarPlacement({ box, caret: rect(700, 320, 2, 100), bar, area });
    expect(first.side).toBe('below-caret');
    const previous = { side: first.side, offset: first.top - box.top };
    // Same line, caret further along: no movement.
    expect(textBarPlacement({ box, caret: rect(760, 320, 2, 100), bar, area, previous }).top).toBe(
        first.top
    );
    // The caret moves down onto the line the bar covers: the bar gets out of the way.
    const caret = rect(700, first.top + 10, 2, 100);
    const next = textBarPlacement({ box, caret, bar, area, previous });
    expect(overlaps(drawn(next), caret)).toBe(false);
});
