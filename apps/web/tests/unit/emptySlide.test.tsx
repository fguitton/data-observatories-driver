import { expect, test } from 'bun:test';

import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';

import { EmptySlideStarters } from '../../src/components/editor/EmptySlideStarters';
import { spanLabel } from '../../src/lib/wallStrip';

const wall = { columns: 16, rows: 4, screenWidth: 1920 };

// Flow review 18: the stage says which columns it shows, as the prototype's canvas label.
test('the canvas label names the columns in view', () => {
    expect(spanLabel(wall, { x: 0, width: 5 * 1920 })).toEqual({
        label: 'Columns 1–5',
        sub: 'of 16 · all 4 rows'
    });
    expect(spanLabel(wall, { x: 2 * 1920 + 0.5, width: 1920 })).toEqual({
        label: 'Column 3',
        sub: 'of 16 · all 4 rows'
    });
    expect(spanLabel(wall, { x: 0, width: 16 * 1920 })).toEqual({
        label: 'Whole display',
        sub: '16 × 4 screens'
    });
    expect(
        spanLabel({ columns: 6, rows: 1, screenWidth: 1920 }, { x: 1920, width: 2.5 * 1920 })
    ).toEqual({ label: 'Columns 2–4', sub: 'of 6 · one row' });
});

test('an empty slide offers Text, Media and Live element', () => {
    const window = new Window();
    window.document.body.innerHTML = renderToStaticMarkup(
        <EmptySlideStarters
            onText={() => {}}
            onMedia={() => {}}
            live={<a href="/split">Live element</a>}
        />
    );
    const group = window.document.querySelector('fieldset[aria-label="Add to this slide"]');
    expect([...(group?.children ?? [])].map((node) => node.textContent)).toEqual([
        'Text',
        'Media',
        'Live element'
    ]);
});
