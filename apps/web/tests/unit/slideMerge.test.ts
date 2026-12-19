import { expect, test } from 'bun:test';

import { mergeSlides } from '../../src/lib/slideMerge';

type Slide = Parameters<typeof mergeSlides>[1][number];
const layer = (numericId: number, config: Record<string, unknown> = {}, extra = {}) => ({
    numericId,
    type: 'shape',
    shape: 'rect',
    config: { zIndex: numericId, cx: 0, cy: 0, width: 10, height: 10, visible: true, ...config },
    ...extra
});
const slide = (id: string, order: number, layers: Slide['layers'], name = id): Slide => ({
    id,
    order,
    name,
    layers
});
const base = [slide('intro', 0, [layer(1), layer(2)]), slide('map', 1, [layer(1)])];
const edit = (slides: Slide[], id: string, change: (s: Slide) => Slide) =>
    slides.map((s) => (s.id === id ? change(s) : s));

test('changes to different attributes, layers and slides on each side merge silently', () => {
    // Main moves layer 1 and renames the map slide; the branch resizes layer 1, recolours layer 2
    // and adds a slide after the intro.
    const main = edit(
        edit(base, 'intro', (s) => ({
            ...s,
            layers: [layer(1, { cx: 50 }), layer(2)]
        })),
        'map',
        (s) => ({ ...s, name: 'Floats' })
    );
    const branch = [
        slide('intro', 0, [layer(1, { width: 99 }), layer(2, {}, { fill: '#ff0000' })]),
        slide('added', 1, [layer(1)]),
        slide('map', 2, [layer(1)])
    ];
    const { slides, conflicts } = mergeSlides(base, main, branch);
    expect(conflicts).toEqual([]);
    expect(slides.map((s) => [s.id, s.order, s.name])).toEqual([
        ['intro', 0, 'intro'],
        ['added', 1, 'added'],
        ['map', 2, 'Floats']
    ]);
    const intro = slides[0]!.layers;
    expect(intro[0]!.config).toMatchObject({ cx: 50, width: 99 });
    expect(intro[1]).toMatchObject({ fill: '#ff0000' });
});

test('the same attribute changed differently on both sides is a conflict, named for a person', () => {
    const main = edit(base, 'intro', (s) => ({
        ...s,
        layers: [layer(1, { cx: 50, label: 'Legend' }), layer(2)]
    }));
    const branch = edit(base, 'intro', (s) => ({
        ...s,
        layers: [layer(1, { cx: 70, label: 'Legend' }), layer(2)]
    }));
    expect(mergeSlides(base, main, branch).conflicts).toEqual([
        { slide: 'intro', slideName: 'intro', layer: 1, what: 'the layer “Legend”’s position' }
    ]);
    // The same change on both sides is not a conflict.
    expect(mergeSlides(base, main, main).conflicts).toEqual([]);
});

test('a slide deleted on one side and changed on the other is a conflict; unchanged, it goes', () => {
    const deleted = base.filter((s) => s.id !== 'map');
    const changed = edit(base, 'map', (s) => ({ ...s, layers: [layer(1, { cx: 5 })] }));
    expect(mergeSlides(base, changed, deleted).conflicts).toEqual([
        {
            slide: 'map',
            slideName: 'map',
            what: 'the slide: deleted on one side, changed on the other'
        }
    ]);
    const { slides, conflicts } = mergeSlides(base, base, deleted);
    expect(conflicts).toEqual([]);
    expect(slides.map((s) => s.id)).toEqual(['intro']);
});

test('two different layers added under the same number on each side are both kept', () => {
    const main = edit(base, 'map', (s) => ({ ...s, layers: [layer(1), layer(2, { cx: 1 })] }));
    const branch = edit(base, 'map', (s) => ({ ...s, layers: [layer(1), layer(2, { cx: 9 })] }));
    const { slides, conflicts } = mergeSlides(base, main, branch);
    expect(conflicts).toEqual([]);
    const map = slides.find((s) => s.id === 'map')!.layers;
    expect(map.map((l) => [l.numericId, (l.config as { cx: number }).cx])).toEqual([
        [1, 0],
        [2, 1],
        [3, 9]
    ]);
});

test('text bodies stay whole: both sides editing the text is one conflict', () => {
    const text = (html: string) =>
        layer(3, {}, { type: 'text', textHtml: html, textState: '{"' + html + '"}' });
    const start = [slide('intro', 0, [text('a')])];
    const { conflicts } = mergeSlides(
        start,
        [slide('intro', 0, [text('main')])],
        [slide('intro', 0, [text('branch')])]
    );
    expect(conflicts.map((c) => c.what)).toEqual(['the text layer’s text']);
});
