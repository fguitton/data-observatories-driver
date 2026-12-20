import { describe, expect, test } from 'bun:test';

import {
    type AccountPreferences,
    mergePreferenceChanges,
    NO_PREFERENCES,
    PREFERENCE_LIMITS,
    PreferenceChange,
    SIZE_CLASSES,
    undeliveredPart
} from '../../src/lib/accountPreferences';
import { preferenceOutbox, type OutboxKeep } from '../../src/lib/preferenceOutbox';

function tab(): OutboxKeep & { entries: Map<string, string> } {
    const entries = new Map<string, string>();
    return {
        entries,
        getItem: (key) => entries.get(key) ?? null,
        setItem: (key, value) => void entries.set(key, value),
        removeItem: (key) => void entries.delete(key)
    };
}

/** A server whose replies the test releases one at a time. */
function server() {
    const requests: {
        change: PreferenceChange;
        leaving: boolean;
        reply: () => void;
        refuse: () => void;
    }[] = [];
    const send = (change: PreferenceChange, leaving: boolean) =>
        new Promise<AccountPreferences>((resolve, reject) =>
            requests.push({
                change,
                leaving,
                reply: () => resolve(NO_PREFERENCES),
                refuse: () => reject(Error('refused'))
            })
        );
    return { requests, send };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function outbox(owner: string, keep: OutboxKeep, send: ReturnType<typeof server>['send']) {
    const calls = { stored: 0, failed: 0 };
    const box = preferenceOutbox(owner, {
        send,
        keep,
        stored: () => {
            calls.stored++;
        },
        failed: () => {
            calls.failed++;
        }
    });
    return Object.assign(box, { calls });
}

describe('the preference outbox', () => {
    test('leaving sends at once a change still queued behind one in flight', async () => {
        const { requests, send } = server();
        const box = outbox('ada', tab(), send);
        box.change({ choices: { 'project-list-filter': 'mine' } });
        box.change({ choices: { 'project-list-view': 'grid' } });
        expect(requests.map((r) => r.change)).toEqual([
            { choices: { 'project-list-filter': 'mine' } }
        ]);
        box.leave();
        expect(requests).toHaveLength(2);
        expect(requests[1]).toMatchObject({
            leaving: true,
            change: { choices: { 'project-list-filter': 'mine', 'project-list-view': 'grid' } }
        });
    });

    test('changes made while one is in flight go together in the next request', async () => {
        const { requests, send } = server();
        const box = outbox('ada', tab(), send);
        box.change({ theme: 'dark' });
        box.change({ choices: { a: '1' } });
        box.change({ panes: [{ sizeClass: 'wide', group: 'g', layout: { x: 40, y: 60 } }] });
        box.change({ choices: { a: '2' } });
        requests[0].reply();
        await settle();
        expect(requests).toHaveLength(2);
        expect(requests[1]).toMatchObject({
            leaving: false,
            change: {
                choices: { a: '2' },
                panes: [{ sizeClass: 'wide', group: 'g', layout: { x: 40, y: 60 } }]
            }
        });
        requests[1].reply();
        await settle();
        expect(box.pending()).toBeNull();
        expect(box.calls.stored).toBe(2);
    });

    test('a setting changed again after sending stays pending', async () => {
        const { requests, send } = server();
        const keep = tab();
        const box = outbox('ada', keep, send);
        box.change({ choices: { view: 'grid', sort: 'name' } });
        box.change({ choices: { view: 'table' } });
        requests[0].reply();
        await settle();
        expect(requests[1].change).toEqual({ choices: { view: 'table' } });
        expect(box.pending()).toEqual({ choices: { view: 'table' } });
        requests[1].reply();
        await settle();
        expect(box.pending()).toBeNull();
        expect(keep.entries.size).toBe(0);
    });

    test('a reloaded page shows and resends the change the account has not yet stored', async () => {
        const keep = tab();
        const before = server();
        const page = outbox('ada', keep, before.send);
        page.change({ choices: { 'project-list-view': 'grid' } });
        page.leave();
        expect(before.requests).toHaveLength(2);

        const after = server();
        const reloaded = outbox('ada', keep, after.send);
        expect(reloaded.pending()).toEqual({ choices: { 'project-list-view': 'grid' } });
        reloaded.deliver();
        expect(after.requests.map((r) => r.change)).toEqual([
            { choices: { 'project-list-view': 'grid' } }
        ]);
        after.requests[0].reply();
        await settle();
        expect(reloaded.pending()).toBeNull();
        expect(keep.entries.size).toBe(0);
    });

    test('a kept change belongs to its account and to the current format', () => {
        const keep = tab();
        outbox('ada', keep, server().send).change({ theme: 'dark' });
        expect(outbox('grace', keep, server().send).pending()).toBeNull();
        expect(keep.entries.size).toBe(0);
        keep.setItem('preferences:pending', JSON.stringify({ owner: 'ada', change: { x: 1 } }));
        expect(outbox('ada', keep, server().send).pending()).toBeNull();
        keep.setItem('preferences:pending', '{');
        expect(outbox('ada', keep, server().send).pending()).toBeNull();
        expect(keep.entries.size).toBe(0);
    });

    test('a refused change is dropped and the account read again', async () => {
        const { requests, send } = server();
        const box = outbox('ada', tab(), send);
        box.change({ theme: 'dark' });
        requests[0].refuse();
        await settle();
        expect(box.pending()).toBeNull();
        expect(box.calls.failed).toBe(1);
        expect(requests).toHaveLength(1);
    });
});

describe('merged changes', () => {
    test('the later value wins and each panel group keeps one layout', () => {
        const merged = mergePreferenceChanges(
            {
                theme: 'dark',
                choices: { a: '1', b: '1' },
                panes: [
                    { sizeClass: 'wide', group: 'g', layout: { x: 50, y: 50 } },
                    { sizeClass: 'large', group: 'g', layout: { x: 20, y: 80 } }
                ]
            },
            {
                choices: { a: null },
                panes: [{ sizeClass: 'wide', group: 'g', layout: null }]
            }
        );
        expect(merged).toEqual({
            theme: 'dark',
            choices: { a: null, b: '1' },
            panes: [
                { sizeClass: 'wide', group: 'g', layout: null },
                { sizeClass: 'large', group: 'g', layout: { x: 20, y: 80 } }
            ]
        });
        expect(undeliveredPart(merged, merged)).toBeNull();
        expect(undeliveredPart(merged, { theme: 'dark', choices: { a: null } })).toEqual({
            choices: { b: '1' },
            panes: merged.panes
        });
    });

    test('a change holds at most one layout for every group of every size class', () => {
        const limit = SIZE_CLASSES.length * PREFERENCE_LIMITS.groups;
        const panes = (count: number) =>
            Array.from({ length: count }, (_, i) => ({
                sizeClass: SIZE_CLASSES[i % SIZE_CLASSES.length][0],
                group: 'g' + Math.floor(i / SIZE_CLASSES.length),
                layout: null
            }));
        expect(PreferenceChange.safeParse({ panes: panes(limit - 1) }).success).toBe(true);
        expect(PreferenceChange.safeParse({ panes: panes(limit) }).success).toBe(true);
        expect(PreferenceChange.safeParse({ panes: panes(limit + 1) }).success).toBe(false);
        const twice = [...panes(1), ...panes(1)];
        expect(PreferenceChange.safeParse({ panes: twice }).success).toBe(false);
        expect(PreferenceChange.safeParse({ pane: panes(1)[0] }).success).toBe(false);
    });
});

test('a late acknowledgement cannot replace a newer keepalive response', async () => {
    const { requests, send } = server();
    const box = outbox('ada', tab(), send);
    box.change({ theme: 'dark' });
    box.change({ theme: 'light' });
    box.leave();
    requests[1]!.reply();
    await settle();
    requests[0]!.reply();
    await settle();
    expect(box.calls.stored).toBe(1);
    expect(box.pending()).toBeNull();
});
test('a network failure keeps the change for a single replay on reconnect', async () => {
    const keep = tab();
    let count = 0;
    const box = preferenceOutbox('ada', {
        keep,
        send: async () => {
            if (!count++) throw new TypeError('network');
            return NO_PREFERENCES;
        },
        stored: () => {},
        failed: () => {}
    });
    box.change({ theme: 'light' });
    await settle();
    expect(count).toBe(1);
    expect(box.pending()).toEqual({ theme: 'light' });
    box.deliver();
    await settle();
    expect(box.pending()).toBeNull();
});
