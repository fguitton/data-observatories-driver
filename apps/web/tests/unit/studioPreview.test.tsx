import { describe, expect, it } from 'bun:test';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';

import { previewWaiting, StudioPreview } from '../../src/components/StudioPreview';
import type { Session } from '../../src/lib/studioLink';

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

describe('StudioPreview on a display (flow review 1)', () => {
    const observatory = {
        layout: { columns: 16, rows: 4, screenWidth: 1920, screenHeight: 1080 },
        commit: 'c',
        slide: 's',
        stage: 'st',
        name: 'Data Observatory',
        entries: [],
        walls: []
    } as unknown as Session;
    const on = (entry: string) =>
        renderToStaticMarkup(
            <QueryClientProvider client={new QueryClient()}>
                <StudioPreview
                    project="p"
                    entry={entry}
                    preview="build"
                    session={observatory}
                    toolbar={{ status: 'Preview', hide: () => {} }}
                />
            </QueryClientProvider>
        );

    it('shows a live element across four columns and every row, not in the panel’s shape', () => {
        const html = on('element/Welcome');
        expect(html).toContain('Columns 1–4');
        expect(html).toContain('all 4 rows');
        // Four columns of 1920 × 1080 screens over four rows, scaled as one.
        expect(html).toContain('width:7680px;height:4320px');
    });

    it('is not called ready until the code has drawn in the frame', () => {
        expect(on('element/Welcome')).toContain('Starting the preview…');
    });

    it('picks a full-screen app’s screen on a map of the display', () => {
        const html = on('application/Tides');
        expect(html).toContain('aria-label="Screen picker"');
        expect(html.match(/aria-label="Screen \d+, column \d+, row \d+"/g)).toHaveLength(64);
        expect(html).toContain('aria-label="Screen 64, column 16, row 4"');
        expect(html).not.toContain('Screen to preview');
    });
});
