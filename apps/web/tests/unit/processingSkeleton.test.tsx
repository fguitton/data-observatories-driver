import { expect, test } from 'bun:test';

import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';

import { ProcessingSkeleton } from '../../src/components/operations/ProcessingSkeleton';

// Flow review 34: the loading Processing page has the loaded page's shape, so it doesn't jump.
test('the Processing skeleton has the five status tiles, two panels and a table', () => {
    const window = new Window();
    window.document.body.innerHTML = renderToStaticMarkup(<ProcessingSkeleton />);
    const page = window.document;
    expect(page.querySelector('[aria-busy]')?.textContent).toContain('Loading processing');
    expect(page.querySelectorAll('[data-part="tiles"] [data-part="tile"]')).toHaveLength(5);
    expect(page.querySelectorAll('[data-part="panel"]')).toHaveLength(2);
    expect(page.querySelectorAll('[data-slot="skeleton-rows"] > span').length).toBeGreaterThan(4);
});
