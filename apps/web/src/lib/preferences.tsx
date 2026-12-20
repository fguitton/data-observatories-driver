import { useAuth } from '@repo/auth/tanstack/hooks';
import { PaneMemoryProvider, type PaneMemory } from '@repo/ui/components/resizable';
import { browserState, tabState } from '@repo/ui/lib/browser-storage';
import { ThemeProvider } from '@repo/ui/lib/theme-provider';
import { type QueryClient, queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import {
    applyPreferenceChange,
    mergePreferenceChanges,
    NO_PREFERENCES,
    sizeClassOf,
    type PreferenceChange,
    type SizeClass,
    type Theme
} from '~/lib/accountPreferences';
import { preferenceOutbox, type PreferenceOutbox } from '~/lib/preferenceOutbox';
import { PreferenceContext, type PreferenceStore } from '~/lib/preferenceStore';
import { $changePreferences, $getPreferences } from '~/server/accountPreferences.fns';

/**
 * The signed-in person's preferences (decision 105), read with the page and changed in place.
 * Every change is sent to their account (see `preferenceOutbox`): leaving or reloading the page
 * mid-change still delivers it. Signed out there is no account: choices last for the page, and the
 * theme stays in this browser (the only local copy, for signed-out screens such as sign-in and the
 * Gallery).
 */
export const preferencesQueryOptions = (owner: string | null | undefined) =>
    queryOptions({
        queryKey: ['account-preferences', owner ?? null],
        queryFn: () => (owner ? $getPreferences() : NO_PREFERENCES),
        staleTime: Infinity
    });

// One outbox per account for the page's lifetime, shared by every provider on it.
const outboxes = new Map<string, PreferenceOutbox>();

function outboxOf(owner: string, queryClient: QueryClient) {
    let outbox = outboxes.get(owner);
    if (outbox) return outbox;
    const { queryKey } = preferencesQueryOptions(owner);
    outbox = preferenceOutbox(owner, {
        send: (change, leaving, receipt) =>
            $changePreferences({
                data: { owner, receipt, change },
                // A change sent on leaving outlives the page (keepalive), like a beacon.
                ...(leaving
                    ? { fetch: (input, init) => fetch(input, { ...init, keepalive: true }) }
                    : {})
            }),
        keep: tabState,
        stored: (preferences) => queryClient.setQueryData(queryKey, preferences),
        failed: () => void queryClient.invalidateQueries({ queryKey })
    });
    outboxes.set(owner, outbox);
    return outbox;
}

const NOTHING_PENDING = () => null;
const IDLE = () => () => undefined;

function useAccountStore(): PreferenceStore {
    const { user } = useAuth();
    const owner = user?.id ?? null;
    const queryClient = useQueryClient();
    const { data } = useQuery(preferencesQueryOptions(owner));
    const outbox = owner && typeof window !== 'undefined' ? outboxOf(owner, queryClient) : null;
    // Pending changes show over the account's record until it has stored them; the server render
    // and hydration see none, then this tab's kept change applies.
    const pending = useSyncExternalStore(
        outbox?.subscribe ?? IDLE,
        outbox?.pending ?? NOTHING_PENDING,
        NOTHING_PENDING
    );
    // Signed out, choices last for the page.
    const [local, setLocal] = useState<PreferenceChange | null>(null);
    useEffect(() => {
        if (!outbox) return;
        outbox.deliver();
        const hidden = () => document.visibilityState === 'hidden' && outbox.leave();
        window.addEventListener('online', outbox.deliver);
        window.addEventListener('pagehide', outbox.leave);
        document.addEventListener('visibilitychange', hidden);
        return () => {
            window.removeEventListener('online', outbox.deliver);
            window.removeEventListener('pagehide', outbox.leave);
            document.removeEventListener('visibilitychange', hidden);
        };
    }, [outbox]);
    const change = useCallback(
        (next: PreferenceChange) => {
            if (outbox) outbox.change(next);
            else setLocal((prev) => (prev ? mergePreferenceChanges(prev, next) : next));
        },
        [outbox]
    );
    const unsaved = outbox ? pending : local;
    const preferences = useMemo(
        () =>
            unsaved
                ? applyPreferenceChange(data ?? NO_PREFERENCES, unsaved)
                : (data ?? NO_PREFERENCES),
        [data, unsaved]
    );
    return useMemo(() => ({ owner, preferences, change }), [owner, preferences, change]);
}

function watchWidth(changed: () => void) {
    window.addEventListener('resize', changed);
    return () => window.removeEventListener('resize', changed);
}

const currentSizeClass = () => sizeClassOf(window.innerWidth);

/**
 * This window's size class; panel sizes are remembered per class. Null while the server renders
 * and while the page hydrates, so the first frame matches the server's default sizes; remembered
 * groups apply their sizes right after.
 */
export function useSizeClass(): SizeClass | null {
    return useSyncExternalStore(watchWidth, currentSizeClass, () => null);
}

function useSignedOutTheme() {
    const [theme, setTheme] = useState<Theme>(
        () =>
            (typeof window === 'undefined'
                ? null
                : (browserState.getItem('theme') as Theme | null)) ?? 'system'
    );
    const choose = useCallback((next: Theme) => {
        if (next === 'system') browserState.removeItem('theme');
        else browserState.setItem('theme', next);
        setTheme(next);
    }, []);
    return [theme, choose] as const;
}

/** Gives the page the person's preferences, theme and remembered panel sizes. */
export function PreferencesProvider({ children }: { children: React.ReactNode }) {
    const store = useAccountStore();
    const { owner, preferences, change } = store;
    const [localTheme, setLocalTheme] = useSignedOutTheme();
    const sizeClass = useSizeClass();
    const setAccountTheme = useCallback((theme: Theme) => change({ theme }), [change]);
    const panes = sizeClass ? preferences.panes[sizeClass] : undefined;
    const memory = useMemo<PaneMemory>(
        () => ({
            layoutOf: (group) => panes?.[group],
            remember: (group, layout) =>
                sizeClass && change({ panes: [{ sizeClass, group, layout }] })
        }),
        [panes, sizeClass, change]
    );
    return (
        <PreferenceContext value={store}>
            <ThemeProvider
                theme={owner ? preferences.theme : localTheme}
                setTheme={owner ? setAccountTheme : setLocalTheme}
            >
                <PaneMemoryProvider memory={memory}>{children}</PaneMemoryProvider>
            </ThemeProvider>
        </PreferenceContext>
    );
}

/** The theme to draw the first frame with: the account's, or null to read this browser's. */
export function useInitialTheme(): Theme | null {
    const { user } = useAuth();
    const { data } = useQuery(preferencesQueryOptions(user?.id));
    return user ? (data ?? NO_PREFERENCES).theme : null;
}
