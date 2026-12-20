import { expect, test } from 'bun:test';

import { SlideUpdates } from './slideUpdates';

const update = { type: 'update_slides' as const, commitId: 'head', slides: [] };
test('offline changes can be retried with a fresh acknowledgement', () => {
    const updates = new SlideUpdates();
    const sent: string[] = [];
    let retry!: () => void;
    updates.send(
        update,
        (m) => sent.push(m.requestId!) > 1,
        (cb) => {
            retry = cb;
        },
        () => true
    );
    retry();
    expect(sent).toHaveLength(2);
    expect(sent[0]).not.toBe(sent[1]);
    updates.settle(sent[1], true);
    retry();
    expect(sent).toHaveLength(2);
});
test('old retries cannot overwrite a newer list or another project', () => {
    const updates = new SlideUpdates();
    let calls = 0;
    let current = true;
    let retry!: () => void;
    const start = () =>
        updates.send(
            update,
            () => {
                calls++;
                return false;
            },
            (cb) => {
                retry = cb;
            },
            () => current
        );
    start();
    const old = retry;
    start();
    old();
    current = false;
    retry();
    expect(calls).toBe(2);
});

test('unconfirmed adds survive a later rename, excluding removed entries', () => {
    const updates = new SlideUpdates();
    const a = { id: 'a', name: 'A', order: 0 },
        b = { id: 'b', name: 'B', order: 1 };
    const send = (slides: (typeof a)[], createSlideId?: string) => {
        let ids: string[] | undefined;
        updates.send(
            { ...update, slides, createSlideId },
            (m) => {
                ids = m.createSlideIds;
                return false;
            },
            () => {},
            () => true
        );
        return ids;
    };
    expect(send([a], 'a')).toEqual(['a']);
    expect(send([a, b], 'b')).toEqual(['a', 'b']);
    expect(send([{ ...b, name: 'Changed' }])).toEqual(['b']);
});
test('Save version waits until the newest slide list is stored, and fails if it is not', async () => {
    const updates = new SlideUpdates(50);
    await updates.stored();
    const sent: string[] = [];
    const send = () =>
        updates.send(
            update,
            (m) => sent.push(m.requestId!) > 0,
            () => {},
            () => true
        );
    send();
    let stored = false;
    const waiting = updates.stored().then(() => (stored = true));
    send();
    updates.settle(sent[0], true);
    await Bun.sleep(0);
    expect(stored).toBe(false);
    updates.settle(sent[1], true);
    await waiting;
    expect(stored).toBe(true);

    send();
    const refused = updates.stored();
    await expect(refused).rejects.toThrow('Your latest slide list changes weren’t confirmed.');
    await expect(updates.stored()).rejects.toThrow('weren’t confirmed');
    send();
    const retried = updates.stored();
    updates.settle(sent[3], true);
    await retried;
});
