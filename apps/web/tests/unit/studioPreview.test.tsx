import { describe, expect, it } from 'bun:test';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';

import { previewWaiting, StudioPreview } from '../../src/components/StudioPreview';

const render = (waiting?: string) =>
    renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
            <StudioPreview
                project="p"
                entry="element/Probe"
                toolbar={{ status: 'Preview couldn’t update', hide: () => {} }}
                waiting={waiting}
            />
        </QueryClientProvider>
    );

describe('StudioPreview without a build', () => {
    it('gives the reason once: under the code while shown there, else in the panel', () => {
        const unavailable =
            'The preview can’t update right now. You can keep editing; your edits are still saved.';
        const shown = render(previewWaiting(unavailable, true));
        expect(shown).not.toContain('The preview can’t update right now');
        expect(shown).toContain('The reason is shown under the code.');
        expect(render(previewWaiting(unavailable, false))).toContain('>' + unavailable + '</p>');
        expect(
            render(previewWaiting('elements/Probe.tsx:3:8 Unexpected token\n  at parse', false))
        ).toContain('>elements/Probe.tsx:3:8 Unexpected token</p>');
        expect(previewWaiting(undefined, false)).toBeUndefined();
    });

    it('says it is building while the first build runs', () => {
        expect(render()).toContain('Building the preview…');
    });
});
