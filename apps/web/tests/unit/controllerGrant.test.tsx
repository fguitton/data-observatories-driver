import { afterAll, expect, test } from 'bun:test';

import {
    buildControllerUrl,
    useControllerGrant,
    type ControllerGrant
} from '@repo/ui/components/project-card';
import { Window } from 'happy-dom';
import { act } from 'react';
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
    let token = null as string | null;
    function Card() {
        token = useControllerGrant('lab', request).token;
        return null;
    }
    const root = createRoot(window.document.createElement('div') as unknown as Element);
    await act(async () => root.render(<Card />));
    expect(token).toBe('token-1');

    await act(async () => announce(2));
    expect(token).toBe('token-2');
    await act(async () => root.unmount());
});

test('custom and native controller URLs carry routing only', () => {
    expect(buildControllerUrl(undefined, 'lab')).toBe('/controller?l=gallery&w=lab');
    const url = new URL(
        buildControllerUrl(
            'https://control.example/{wallId}?_gem_t=old&_viz_t=old&w=other&mode=dark',
            'lab'
        )
    );
    expect(url.href).toBe('https://control.example/lab?w=lab&mode=dark&l=gallery');
    expect(buildControllerUrl('javascript:void(0)', 'lab')).toBe('/controller?l=gallery&w=lab');
});

test('a refused renewal cannot be revived by a later binding announcement', async () => {
    let announce: (n: number) => void = () => {};
    let count = 0;
    const request = async (): Promise<ControllerGrant> =>
        ++count === 1
            ? {
                  token: 'first',
                  expiresAt: Date.now() + 3600000,
                  revision: 1,
                  launchId: 'launch',
                  watch(fn) {
                      announce = fn;
                      return () => {};
                  }
              }
            : count === 2
              ? { refused: true }
              : 'other';
    let token: string | null = null;
    function Card() {
        token = useControllerGrant('lab', request).token;
        return null;
    }
    const root = createRoot(window.document.createElement('div') as unknown as Element);
    await act(async () => root.render(<Card />));
    await act(async () => announce(2));
    expect(token).toBeNull();
    await act(async () => announce(3));
    expect(count).toBe(2);
    await act(async () => root.unmount());
});
