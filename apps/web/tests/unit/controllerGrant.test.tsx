import { afterAll, expect, test } from 'bun:test';

import { useControllerGrant, type ControllerGrant } from '@repo/ui/components/project-card';
import { Window } from 'happy-dom';
import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';

// A document to render into. The other test files in this process run without one, so restore
// the globals that were there afterwards.
const window = new Window({ url: 'http://localhost/' });
const globals = {
    window,
    document: window.document,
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

test('resuming from the orb mounts the controller with the newest grant, not the first one', async () => {
    // The wall's binding changes while the card is open (a screen joins), so the grant is renewed.
    let announce: (revision: number) => void = () => {};
    const grants: ControllerGrant[] = [1, 2].map((revision) => ({
        token: 'token-' + revision,
        expiresAt: Date.now() + 3_600_000,
        revision,
        launchId: 'launch',
        watch: (refresh) => {
            announce = refresh;
            return () => {};
        }
    }));
    const request = async () => grants.shift() ?? null;
    const renewals: unknown[] = [];
    const frame = { contentWindow: { postMessage: (data: unknown) => renewals.push(data) } };
    let token = null as string | null;
    function Card() {
        const ref = useRef(frame as unknown as HTMLIFrameElement);
        token = useControllerGrant('lab', request, false, ref).token;
        return null;
    }
    const root = createRoot(window.document.createElement('div') as unknown as Element);
    await act(async () => root.render(<Card />));
    expect(token).toBe('token-1');

    await act(async () => announce(2));
    // The open frame is told by message; a frame mounted after this one uses the new token.
    expect(renewals).toEqual([{ type: 'vizzy:renew', wallId: 'lab', token: 'token-2' }]);
    expect(token).toBe('token-2');
    await act(async () => root.unmount());
});
