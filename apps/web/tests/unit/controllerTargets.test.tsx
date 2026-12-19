import { expect, test } from 'bun:test';

import { ControllerActions } from '@repo/ui/components/controller-actions';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';

// Flow review 23 and decision 53: the controller's primary actions are 56 px touch targets.
test('the controller actions are primary touch targets', () => {
    const window = new Window();
    window.document.body.innerHTML = renderToStaticMarkup(
        <ControllerActions onMinimise={() => {}} onRefresh={() => {}} onEnd={() => {}} />
    );
    const html = window.document;
    for (const name of [
        'Hide controls',
        'Reload display screens',
        'Hold to end the presentation'
    ]) {
        const button = html.querySelector(`button[aria-label="${name}"]`);
        expect(button?.className.split(' ')).toContain('size-touch-primary');
    }
});
