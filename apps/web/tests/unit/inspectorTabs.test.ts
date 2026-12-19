import { expect, test } from 'bun:test';

import { inspectorTabs } from '../../src/lib/inspectorTabs';

// Flow review 33: with nothing selected there is no Element tab, only Slide, Layers and Media.
test('the inspector offers Element only while something is selected', () => {
    expect(inspectorTabs(false).map(([, label]) => label)).toEqual(['Slide', 'Layers', 'Media']);
    expect(inspectorTabs(true).map(([, label]) => label)).toEqual([
        'Element',
        'Slide',
        'Layers',
        'Media'
    ]);
});
