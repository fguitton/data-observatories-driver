import { describe, expect, test } from 'bun:test';

import { applyListMove, assetKey, filterLayers, foldText, mediaKeys } from './layerSearch';
import type { LayerWithEditorState } from './types';

let next = 1;
const layer = (fields: Record<string, unknown>, label?: string) =>
    ({
        numericId: next++,
        config: { zIndex: 0, ...(label ? { label } : {}) },
        ...fields
    }) as unknown as LayerWithEditorState;
const text = (textHtml: string, label?: string) => layer({ type: 'text', textHtml }, label);
const image = (url: string, name?: string) => layer({ type: 'image', url, name });
const ids = (matches: { layer: LayerWithEditorState }[]) => matches.map((m) => m.layer.numericId);

describe('searching layers', () => {
    test('folding ignores case and accents', () => {
        expect(foldText('Écoles DU Café')).toBe('ecoles du cafe');
        expect(foldText('Ångström')).toBe('angstrom');
    });

    test('a blank query keeps every layer in order', () => {
        const stack = [text('<p>One</p>'), text('<p>Two</p>')];
        expect(ids(filterLayers(stack, '   '))).toEqual(ids(stack.map((l) => ({ layer: l }))));
    });

    test('names match without case or accents', () => {
        const café = image('/api/assets/a.png', 'Café terrace.png');
        const other = image('/api/assets/b.png', 'Harbour.png');
        const matches = filterLayers([café, other], 'CAFE');
        expect(ids(matches)).toEqual([café.numericId]);
        expect(matches[0]?.source).toBe('name');
    });

    test('a renamed Text layer is still found by its words, with an excerpt', () => {
        const title = text('<p>Rainfall over the</p><p>Pennines&nbsp;in 2024</p>', 'Title');
        const [match] = filterLayers([title], 'pennines in');
        expect(match?.layer).toBe(title);
        expect(match?.source).toBe('text');
        expect(match?.excerpt).toContain('Pennines in 2024');
    });

    test('images match the text recognised in their library asset', () => {
        const poster = image('/api/assets/poster.png?v=2', 'poster.png');
        const plain = image('/api/assets/plain.png', 'plain.png');
        const imageText = new Map([['poster.png', 'Glacier Observatory opening hours']]);
        const matches = filterLayers([plain, poster], 'glacier', imageText);
        expect(ids(matches)).toEqual([poster.numericId]);
        expect(matches[0]?.source).toBe('image');
        expect(matches[0]?.excerpt).toBe('Glacier Observatory opening hours');
    });

    test('long matched text is cut to a short excerpt around the match', () => {
        const words = 'alpha '.repeat(40) + 'needle ' + 'omega '.repeat(40);
        const [match] = filterLayers([text(`<p>${words}</p>`, 'Long')], 'needle');
        expect(match?.excerpt?.startsWith('…')).toBe(true);
        expect(match?.excerpt?.endsWith('…')).toBe(true);
        expect(match?.excerpt).toContain('needle');
        expect(match!.excerpt!.length).toBeLessThan(80);
    });

    test('media keys name library files once, without uploads or inline data', () => {
        const stack = [
            image('/api/assets/a.png'),
            image('a.png'),
            image('data:image/png;base64,AAAA'),
            layer({ type: 'video', url: '/api/assets/clip.mp4' }),
            layer({ type: 'image', url: '/api/assets/up.png', isUploading: true }),
            text('<p>x</p>')
        ];
        expect(mediaKeys(stack)).toEqual(['a.png', 'clip.mp4']);
        expect(assetKey('/api/assets/x/y.png#frag')).toBe('x/y.png');
    });
});

describe('moving rows in a filtered list', () => {
    // The whole stack, front first. The filter shows only the capital letters.
    const order = ['A', 'x1', 'B', 'x2', 'x3', 'C', 'x4', 'D'];

    test('dropping above a row lands just in front of it; hidden rows keep their order', () => {
        // Shown: A B C D. Drag D up onto B.
        expect(applyListMove(order, { ids: ['D'], overId: 'B', placement: 'before' })).toEqual([
            'A',
            'x1',
            'D',
            'B',
            'x2',
            'x3',
            'C',
            'x4'
        ]);
    });

    test('dropping below a row lands just behind it, not past the hidden rows after it', () => {
        // Drag A down onto C.
        expect(applyListMove(order, { ids: ['A'], overId: 'C', placement: 'after' })).toEqual([
            'x1',
            'B',
            'x2',
            'x3',
            'C',
            'A',
            'x4',
            'D'
        ]);
    });

    test('several rows move together and keep their own order', () => {
        expect(applyListMove(order, { ids: ['D', 'A'], overId: 'C', placement: 'before' })).toEqual(
            ['x1', 'B', 'x2', 'x3', 'A', 'D', 'C', 'x4']
        );
    });

    test('the filtered result matches the unfiltered list for the same drop', () => {
        const all = ['A', 'B', 'C', 'D'];
        expect(applyListMove(all, { ids: ['B'], overId: 'D', placement: 'after' })).toEqual([
            'A',
            'C',
            'D',
            'B'
        ]);
    });

    test('a drop onto a moved row or an unknown row changes nothing', () => {
        expect(applyListMove(order, { ids: ['A'], overId: 'A', placement: 'after' })).toBeNull();
        expect(applyListMove(order, { ids: ['A'], overId: 'Z', placement: 'after' })).toBeNull();
        expect(applyListMove(order, { ids: ['Z'], overId: 'A', placement: 'after' })).toBeNull();
    });
});
