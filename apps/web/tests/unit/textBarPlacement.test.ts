import { expect, test } from 'bun:test';

import { textBarPlacement } from '../../src/lib/textBarPlacement';

const area = { left: 320, right: 1120 };

test('a text bar that fits stays under its text', () => {
    expect(textBarPlacement({ left: 420, width: 600 }, area, 0)).toEqual({
        shift: 0,
        maxWidth: 784
    });
});

test('a text bar that would run under the inspector moves left so Done stays on the slide', () => {
    // The text starts at 420 and the bar is 768 wide: unmoved, its right edge is at 1188.
    const { shift } = textBarPlacement({ left: 420, width: 768 }, area, 0);
    expect(420 + shift + 768).toBe(1112);
    // Measured again after the move, it stays where it is.
    expect(textBarPlacement({ left: 420 + shift, width: 768 }, area, shift).shift).toBe(shift);
});

test('a text bar never starts left of the slide area, and wraps to its width', () => {
    expect(textBarPlacement({ left: 300, width: 400 }, area, 0).shift).toBe(28);
    const narrow = textBarPlacement({ left: 330, width: 900 }, area, 0);
    expect(narrow).toEqual({ shift: -2, maxWidth: 784 });
});
