import { openInteractionEditor, placeLayers } from '../support/editorStage';
import { actorStorageState } from '../support/harness';
import { expect, test, type Page } from '../support/test';

test.use({ storageState: actorStorageState('user_editor') });

const shape = (numericId: number, label: string, zIndex: number) => ({
    numericId,
    type: 'shape',
    shape: 'rectangle',
    config: {
        cx: 300 + (numericId % 10) * 60,
        cy: 300,
        width: 120,
        height: 80,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex,
        visible: true,
        label
    },
    fill: '#2563eb',
    strokeColor: '#bfdbfe',
    strokeDash: [],
    strokeWidth: 4
});
const text = (numericId: number, words: string, zIndex: number) => ({
    numericId,
    type: 'text',
    textHtml: `<p>${words}</p>`,
    config: {
        cx: 300,
        cy: 600,
        width: 400,
        height: 80,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex,
        visible: true
    }
});

// Front first. A search for "cafe" shows the four café layers; the others sit between them.
const NAMES = [
    'Café sign',
    'Tide gauge',
    'Le menu du café',
    'Harbour wall',
    'Rain gauge',
    'CAFÉ door',
    'Pier',
    'Café garden'
];
const BASE = 940;
const LAYERS = NAMES.map((name, index) => {
    const id = BASE + index;
    const zIndex = 4000 - index;
    return index === 2 ? text(id, name, zIndex) : shape(id, name, zIndex);
});
const IDS = LAYERS.map((layer) => layer.numericId);

/** The test's layers in stack order, front first, by name. */
function stackOrder(page: Page) {
    return page.evaluate(
        ({ ids, names, base }) => {
            const { layers } = (
                window as unknown as {
                    __EDITOR_STORE__: {
                        getState: () => {
                            layers: Map<number, { numericId: number; config: { zIndex: number } }>;
                        };
                    };
                }
            ).__EDITOR_STORE__.getState();
            return [...layers.values()]
                .filter((layer) => ids.includes(layer.numericId))
                .sort((a, b) => b.config.zIndex - a.config.zIndex)
                .map((layer) => names[layer.numericId - base]);
        },
        { ids: IDS, names: NAMES, base: BASE }
    );
}

/** The same order as the server holds it, so a drop is known to have been sent. */
function projectedOrder(page: Page) {
    return page.evaluate(
        ({ ids, names, base }) => {
            const { projected } = (
                window as unknown as {
                    __EDITOR_ENGINE__: {
                        projected: Map<number, { config: { zIndex: number } }>;
                    };
                }
            ).__EDITOR_ENGINE__;
            return ids
                .filter((id) => projected.has(id))
                .sort((a, b) => projected.get(b)!.config.zIndex - projected.get(a)!.config.zIndex)
                .map((id) => names[id - base]);
        },
        { ids: IDS, names: NAMES, base: BASE }
    );
}

test('the Layers search narrows the list and a drag there moves the right layer', async ({
    page
}) => {
    await openInteractionEditor(page);
    await placeLayers(page, LAYERS);
    try {
        await page.getByRole('tab', { name: 'Layers' }).click();
        const panel = page.getByRole('tabpanel', { name: 'Layers' });
        const row = (name: string) => panel.locator('[data-list-row]', { hasText: name });
        const shown = () =>
            panel
                .locator('[data-list-row]')
                .evaluateAll((rows) => rows.map((row) => row.textContent ?? '').filter(Boolean));
        await expect.poll(() => stackOrder(page)).toEqual(NAMES);
        await row('Pier').click();

        // Case and accents are ignored; the renamed shapes match by name, the Text by its words.
        const search = panel.getByRole('searchbox', { name: 'Search layers' });
        await search.fill('cafe');
        await expect(panel.locator('[data-list-row]')).toHaveCount(4);
        await expect(
            panel.getByText(/^4 of \d+ layers match · 1 selected layer is not shown$/)
        ).toBeVisible();
        const visible = await shown();
        expect(visible.map((t) => NAMES.find((n) => t.includes(n)))).toEqual([
            'Café sign',
            'Le menu du café',
            'CAFÉ door',
            'Café garden'
        ]);

        const drag = async (from: string, to: string, edge: 'top' | 'bottom') => {
            const a = (await row(from).boundingBox())!;
            const b = (await row(to).boundingBox())!;
            await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
            await page.mouse.down();
            await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2 + 8, { steps: 4 });
            const y = edge === 'top' ? b.y + b.height / 4 : b.y + (b.height * 3) / 4;
            await page.mouse.move(b.x + b.width / 2, y, { steps: 12 });
            await page.mouse.up();
        };

        // Up: the back café layer lands just in front of the menu, not in front of Tide gauge.
        await drag('Café garden', 'Le menu du café', 'top');
        const afterUp = [
            'Café sign',
            'Tide gauge',
            'Café garden',
            'Le menu du café',
            'Harbour wall',
            'Rain gauge',
            'CAFÉ door',
            'Pier'
        ];
        await expect.poll(() => stackOrder(page)).toEqual(afterUp);
        await expect.poll(() => projectedOrder(page)).toEqual(afterUp);

        // Down: the front café layer lands just behind the door, still in front of Pier.
        await drag('Café sign', 'CAFÉ door', 'bottom');
        const afterDown = [
            'Tide gauge',
            'Café garden',
            'Le menu du café',
            'Harbour wall',
            'Rain gauge',
            'CAFÉ door',
            'Café sign',
            'Pier'
        ];
        await expect.poll(() => stackOrder(page)).toEqual(afterDown);
        await expect.poll(() => projectedOrder(page)).toEqual(afterDown);
        await expect(panel.locator('[data-list-row]')).toHaveCount(4);

        // Escape clears the search and every layer shows again, in the new order.
        await search.press('Escape');
        await expect(search).toHaveValue('');
        await expect(row('Pier')).toBeVisible();
        await expect(row('Tide gauge')).toBeVisible();

        // Search again; Down steps from the box into the rows, and Enter there selects one.
        await search.fill('gauge');
        await expect(panel.locator('[data-list-row]')).toHaveCount(2);
        await search.press('ArrowDown');
        await expect(row('Tide gauge')).toBeFocused();
        await page.keyboard.press('ArrowDown');
        await expect(row('Rain gauge')).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(row('Rain gauge').locator('[aria-current="true"]')).toBeVisible();
        await panel.getByRole('button', { name: 'Clear search' }).click();
        await expect(search).toBeFocused();
        await expect(search).toHaveValue('');
    } finally {
        await page.evaluate((ids) => {
            const store = (
                window as unknown as {
                    __EDITOR_STORE__: { getState: () => { removeLayer: (id: number) => void } };
                }
            ).__EDITOR_STORE__;
            for (const id of ids) store.getState().removeLayer(id);
        }, IDS);
    }
});
