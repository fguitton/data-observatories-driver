import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { browserStorage } from '@repo/ui/lib/browser-storage';

import { storedSignedOutTheme } from '../../src/lib/earlyTheme';

const storage = (entries: Record<string, string>) => ({
    getItem: (key: string) => entries[key] ?? null,
    setItem: (key: string, value: string) => {
        entries[key] = value;
    },
    removeItem: (key: string) => {
        delete entries[key];
    }
});

describe('the signed-out theme', () => {
    test('the early script reads only the current record', () => {
        expect(storedSignedOutTheme(storage({ theme: 'dark' }))).toBeNull();
        expect(storedSignedOutTheme(storage({ 'vizzy:browser:theme': 'v9:dark' }))).toBeNull();
        expect(
            storedSignedOutTheme(storage({ theme: 'light', 'vizzy:browser:theme': 'v1:dark' }))
        ).toBe('dark');
    });

    test('the inlined early script reads the theme only through that function', () => {
        const root = readFileSync(new URL('../../src/routes/__root.tsx', import.meta.url), 'utf8');
        expect(root).toContain('(${storedSignedOutTheme.toString()})(localStorage)');
        expect(root).not.toContain("getItem('theme')");
    });

    test('browser storage reads and writes only the current record, never the old key', () => {
        const entries: Record<string, string> = { theme: 'dark' };
        const state = browserStorage('localStorage', () => storage(entries));
        expect(state.getItem('theme')).toBeNull();
        expect(entries).toEqual({ theme: 'dark' });
        state.setItem('theme', 'light');
        expect(state.getItem('theme')).toBe('light');
        state.removeItem('theme');
        expect(entries).toEqual({ theme: 'dark' });
    });
});
