import { expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { ScreenSeams } from '../../src/components/ScreenSeams';

// Flow reviews 18 and 31: a slide reads as a display of screens, not as one dark bar.
test('the seams mark each screen of a display, and none for a single screen', () => {
    const html = renderToStaticMarkup(<ScreenSeams columns={16} rows={4} />);
    expect(html).toContain('data-seams="16 × 4"');
    expect(html).toContain('background-size:6.25% 25%');
    expect(renderToStaticMarkup(<ScreenSeams columns={1} rows={1} />)).toBe('');
});
