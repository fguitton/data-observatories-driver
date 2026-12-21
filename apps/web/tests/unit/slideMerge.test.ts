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
    expect(mergeSlides(base, main, branch).conflicts).toMatchObject([
        {
            key: 'intro/layer/1',
            slide: 'intro',
            slideName: 'intro',
            layer: 1,
            what: 'the layer “Legend”’s position'
        }
    ]);
    // The same change on both sides is not a conflict.
    expect(mergeSlides(base, main, main).conflicts).toEqual([]);
});

test('a slide deleted on one side and changed on the other is a conflict; unchanged, it goes', () => {
    const deleted = base.filter((s) => s.id !== 'map');
    const changed = edit(base, 'map', (s) => ({ ...s, layers: [layer(1, { cx: 5 })] }));
    expect(mergeSlides(base, changed, deleted).conflicts).toMatchObject([
        {
            key: 'map',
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

test('each conflict can be settled by choosing main’s or the experiment’s side (VER-22)', () => {
    const main = edit(
        edit(base, 'intro', (s) => ({
            ...s,
            name: 'Welcome',
            layers: [layer(1, { cx: 50, width: 20 }), layer(2)]
        })),
        'map',
        (s) => ({ ...s, layers: [layer(1, { cx: 5 })] })
    );
    const branch = edit(
        base.filter((s) => s.id !== 'map'),
        'intro',
        (s) => ({ ...s, name: 'Hello', layers: [layer(1, { cx: 70 }), layer(2, { cy: 3 })] })
    );
    const open = mergeSlides(base, main, branch);
    expect(open.conflicts.map((c) => c.key)).toEqual(['intro/name', 'intro/layer/1', 'map']);
    // The experiment's name and position, and main's changed map slide.
    const settled = mergeSlides(base, main, branch, {
        'intro/name': 'branch',
        'intro/layer/1': 'branch',
        map: 'main'
    });
    expect(settled.conflicts).toEqual([]);
    expect(settled.slides.map((s) => [s.id, s.name])).toEqual([
        ['intro', 'Hello'],
        ['map', 'map']
    ]);
    const [one, two] = settled.slides[0]!.layers;
    // The chosen side wins only the clashing field; main's resize and the branch's move both stay.
    expect(one!.config).toMatchObject({ cx: 70, width: 20 });
    expect(two!.config).toMatchObject({ cy: 3 });
    expect(settled.slides[1]!.layers[0]!.config).toMatchObject({ cx: 5 });
    // Choosing the other way deletes the map slide.
    expect(
        mergeSlides(base, main, branch, {
            'intro/name': 'main',
            'intro/layer/1': 'main',
            map: 'branch'
        }).slides.map((s) => [s.id, s.name])
    ).toEqual([['intro', 'Welcome']]);
});

test('independent program parameters combine and a conflicting parameter gets its own choice', () => {
    const screen = (a: number, b: number): Slide[] => [
        { ...base[0]!, program: { kind: 'slide', name: 'dashboard', parameters: { a, b } } }
    ];
    const combined = mergeSlides(screen(1, 1), screen(2, 1), screen(1, 2));
    expect(combined.conflicts).toEqual([]);
    expect(combined.slides[0]!.program).toMatchObject({ parameters: { a: 2, b: 2 } });
    const open = mergeSlides(screen(1, 1), screen(2, 1), screen(3, 2));
    expect(open.conflicts.map((c) => c.key)).toEqual(['intro/background/parameter/a']);
    const fixed = mergeSlides(screen(1, 1), screen(2, 1), screen(3, 2), {
        'intro/background/parameter/a': 'main'
    });
    expect(fixed.slides[0]!.program).toMatchObject({ parameters: { a: 2, b: 2 } });
});
test('two overlapping fields on a layer can be settled separately', () => {
    const variant = (cx: number, width: number) => [slide('intro', 0, [layer(1, { cx, width })])];
    const args = [variant(0, 10), variant(4, 12), variant(9, 20)] as const;
    const open = mergeSlides(...args);
    expect(open.conflicts.map((c) => c.key).sort()).toEqual([
        'intro/layer/1/config.cx',
        'intro/layer/1/config.width'
    ]);
    const fixed = mergeSlides(...args, {
        'intro/layer/1/config.cx': 'main',
        'intro/layer/1/config.width': 'branch'
    });
    expect(fixed.conflicts).toEqual([]);
    expect(fixed.slides[0]!.layers[0]!.config).toMatchObject({ cx: 4, width: 20 });
});
