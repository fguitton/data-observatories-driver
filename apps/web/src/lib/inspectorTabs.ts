import type { InspectorTab } from './editorStore.types';

const TABS: [InspectorTab, string][] = [
    ['element', 'Element'],
    ['slide', 'Slide'],
    ['layers', 'Layers'],
    ['media', 'Media']
];

/** The editor inspector's tabs: Element only while something is selected (flow review 33). */
export function inspectorTabs(selected: boolean) {
    return selected ? TABS : TABS.filter(([value]) => value !== 'element');
}
