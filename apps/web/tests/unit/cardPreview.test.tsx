import { expect, test } from 'bun:test';

import { CardPreview } from '@repo/ui/components/card-preview';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';

const render = (count: number) => {
    const window = new Window();
    window.document.body.innerHTML = renderToStaticMarkup(
        <CardPreview
            name="Ocean heat"
            images={Array.from({ length: count }, (_, i) => ({ src: `/img/${i}.png` }))}
        />
    );
    return window.document;
};

// Flow review 16: Preview shows the presentation's images large, stepped at touch size.
test('Preview steps through the presentation images', () => {
    const page = render(3);
    expect(page.querySelector('figure')?.getAttribute('aria-label')).toBe('Preview of Ocean heat');
    expect(page.querySelector('figcaption')?.textContent).toContain('1 / 3');
    const previous = page.querySelector('button[aria-label="Previous image"]');
    const next = page.querySelector('button[aria-label="Next image"]');
    expect(previous?.hasAttribute('disabled')).toBe(true);
    expect(next?.hasAttribute('disabled')).toBe(false);
    expect(next?.className).toContain('size-touch-primary');
});

test('one image needs no stepping', () => {
    expect(render(1).querySelector('figcaption')).toBeNull();
});
