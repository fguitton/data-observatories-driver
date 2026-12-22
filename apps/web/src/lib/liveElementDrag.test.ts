import { describe, expect, test } from 'bun:test';

import { carriesLiveElement, droppedLiveElement, startLiveElementDrag } from './liveElementDrag';

function transfer() {
    const data = new Map<string, string>();
    return {
        effectAllowed: 'all' as DataTransfer['effectAllowed'],
        get types() {
            return [...data.keys()];
        },
        getData: (type: string) => data.get(type) ?? '',
        setData: (type: string, value: string) => void data.set(type, value)
    };
}

describe('live element drag', () => {
    test('carries a live element to a drop on the same project', () => {
        const data = transfer();
        startLiveElementDrag(data, 'project-a', 'Clock');
        expect(data.effectAllowed).toBe('copy');
        expect(carriesLiveElement(data)).toBe(true);
        expect(droppedLiveElement(data, 'project-a')).toBe('vizzy:element/Clock');
    });

    test('refuses another project, other drags and malformed names', () => {
        const data = transfer();
        startLiveElementDrag(data, 'project-a', 'Clock');
        expect(droppedLiveElement(data, 'project-b')).toBeNull();

        const other = transfer();
        other.setData('text/plain', 'elements/Clock.tsx');
        expect(carriesLiveElement(other)).toBe(false);
        expect(droppedLiveElement(other, 'project-a')).toBeNull();

        const nested = transfer();
        startLiveElementDrag(nested, 'project-a', '../Clock');
        expect(droppedLiveElement(nested, 'project-a')).toBeNull();

        const broken = transfer();
        broken.setData('application/x-vizzy-live-element', '{');
        expect(droppedLiveElement(broken, 'project-a')).toBeNull();
    });
});
