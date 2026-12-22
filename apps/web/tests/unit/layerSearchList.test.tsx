import { afterAll, beforeEach, expect, mock, test } from 'bun:test';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

import type { ListMove } from '../../src/lib/layerSearch';
import type { LayerWithEditorState } from '../../src/lib/types';

// A document to render into; restore the globals for the other test files in this process.
const window = new Window({ url: 'http://localhost/' });
const globals = {
    window,
    document: window.document,
    navigator: window.navigator,
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    getComputedStyle: window.getComputedStyle.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true
};
const scope = globalThis as Record<string, unknown>;
const before = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(scope, name)] as const
);
Object.assign(globalThis, globals);
afterAll(async () => {
    for (const [name, descriptor] of before)
        if (descriptor) Object.defineProperty(scope, name, descriptor);
        else delete scope[name];
    await window.happyDOM.close();
});

// The store holds a slide of eight layers; reorders and selections are recorded, not sent.
type Call = { name: string; args: unknown[] };
const calls: Call[] = [];
const config = (zIndex: number) => ({ cx: 0, cy: 0, width: 10, height: 10, zIndex, visible: true });
const layer = (id: number, fields: Record<string, unknown>) =>
    ({ numericId: id, config: config(id), ...fields }) as unknown as LayerWithEditorState;
// zIndex is the id, so the list (front first) reads 8 down to 1.
const stack = [
    layer(1, { type: 'text', textHtml: '<p>Café opening</p>' }),
    layer(2, { type: 'shape', shape: 'rectangle' }),
    layer(3, { type: 'image', url: '/api/assets/poster.png', name: 'poster.png' }),
    layer(4, { type: 'shape', shape: 'oval' }),
    layer(5, { type: 'text', textHtml: '<p>Cafe menu</p>' }),
    layer(6, { type: 'shape', shape: 'rectangle' }),
    layer(7, { type: 'text', textHtml: '<p>Footer</p>' }),
    layer(8, { type: 'text', textHtml: '<p>CAFÉ title</p>' })
];
let state: Record<string, unknown> = {};
const useEditorStore = Object.assign(
    (select: (s: Record<string, unknown>) => unknown) => select(state),
    { getState: () => state }
);
mock.module('../../src/lib/editorStore', () => ({ useEditorStore }));
mock.module('../../src/server/projects.queries', () => ({
    layerImageTextQueryOptions: (projectId: string, keys: string[]) => ({
        queryKey: ['layer-image-text', projectId, keys],
        queryFn: async () => ({ 'poster.png': 'Grand café reopening' })
    })
}));

// The list's drag surface is replaced by one that shows the rows it is given and lets the test
// drop them: a real pointer drag needs layout, which the end-to-end test covers.
let dragList: {
    items: { id: string }[];
    selectedIds: string[];
    onReorder: (items: { id: string }[], move: ListMove) => void;
    onSelect: (id: string, shift: boolean, ctrl: boolean) => void;
} | null = null;
mock.module('../../src/components/DraggableList', () => ({
    LIST_ROW: '[data-list-row]',
    DraggableList: (
        props: NonNullable<typeof dragList> & {
            itemRenderer: (item: { id: string }, p: { isSelected: boolean }) => ReactNode;
        }
    ) => {
        dragList = props;
        return props.items.map((item) => (
            <div key={item.id} data-list-row="" data-id={item.id}>
                {props.itemRenderer(item, { isSelected: props.selectedIds.includes(item.id) })}
            </div>
        ));
    }
}));

const { LayerList } = await import('../../src/components/LayerList');

beforeEach(() => {
    calls.length = 0;
    dragList = null;
    state = {
        layers: new Map(stack.map((l) => [l.numericId, l])),
        projectId: '0123456789abcdef01234567',
        selectedLayerIds: ['8', '2'],
        stageLayout: { columns: 1, rows: 1, screenWidth: 1920, screenHeight: 1080 },
        reorderLayers: (...args: unknown[]) => calls.push({ name: 'reorder', args }),
        toggleLayerSelection: (...args: unknown[]) => calls.push({ name: 'select', args }),
        setHoveredLayerId: () => {},
        toggleLayerVisibility: () => {},
        toggleLayerLock: () => {}
    };
});

async function mount() {
    const host = window.document.createElement('div');
    window.document.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    await act(async () =>
        root.render(
            <QueryClientProvider client={new QueryClient()}>
                <LayerList />
            </QueryClientProvider>
        )
    );
    const input = host.querySelector('input[aria-label="Search layers"]')!;
    const type = async (value: string) => {
        await act(async () => {
            // happy-dom's input events do not reach React's change tracking, so call the
            // handler React gave the element, as a typed character would.
            const key = Object.keys(input).find((k) => k.startsWith('__reactProps'))!;
            const props = (input as unknown as Record<string, { onChange: (e: unknown) => void }>)[
                key
            ]!;
            props.onChange({ target: { value } });
        });
        // Let the image text query settle.
        await act(async () => new Promise((done) => setTimeout(done, 10)));
    };
    const shown = () => dragList?.items.map((i) => i.id) ?? [];
    return { host, root, type, shown };
}

test('typing narrows the rows, says how many match, and clears', async () => {
    const { host, root, type, shown } = await mount();
    expect(shown()).toEqual(['8', '7', '6', '5', '4', '3', '2', '1']);

    await type('cafe');
    // Name and text ignore case and accents; the poster matches its recognised text.
    expect(shown()).toEqual(['8', '5', '3', '1']);
    expect(host.textContent).toContain('4 of 8 layers match');
    expect(host.textContent).toContain('In image: Grand café reopening');
    // A selected layer the filter hides is said, and a drag does not carry it.
    expect(dragList?.selectedIds).toEqual(['8']);
    expect(host.textContent).toContain('1 selected layer is not shown');

    await type('nothing like it');
    expect(host.textContent).toContain('No layers match');

    await act(async () =>
        (
            host.querySelector('button[aria-label="Clear search"]') as unknown as {
                click: () => void;
            }
        ).click()
    );
    expect(shown()).toHaveLength(8);
    expect(host.textContent).not.toContain('match');
    await act(async () => root.unmount());
});

test('a drop in the filtered list moves the right layer in the whole stack', async () => {
    const { root, type } = await mount();
    await type('cafe');
    // Shown front first: 8 5 3 1. Drop layer 1 above layer 5.
    await act(async () =>
        dragList!.onReorder([], { ids: ['1'], overId: '5', placement: 'before' })
    );
    const reorder = calls.find((c) => c.name === 'reorder');
    // reorderLayers takes the stack back to front: 1 now sits just in front of 5, and the
    // hidden layers 2, 4, 6 and 7 keep their places around it.
    const backToFront = (reorder!.args[0] as LayerWithEditorState[]).map((l) => l.numericId);
    expect(backToFront).toEqual([2, 3, 4, 5, 1, 6, 7, 8]);
    await act(async () => root.unmount());
});

test('a shift range runs over the rows shown', async () => {
    const { root, type } = await mount();
    await type('cafe');
    await act(async () => dragList!.onSelect('1', true, false));
    expect(calls.at(-1)).toEqual({
        name: 'select',
        args: ['1', true, false, ['8', '5', '3', '1']]
    });
    await act(async () => root.unmount());
});
