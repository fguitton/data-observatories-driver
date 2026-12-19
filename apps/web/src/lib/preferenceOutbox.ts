import {
    type AccountPreferences,
    mergePreferenceChanges,
    PreferenceChange,
    undeliveredPart
} from '~/lib/accountPreferences';

/** Where a page keeps its undelivered change, so a reload resends it: this tab's storage. */
export type OutboxKeep = {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
    removeItem: (key: string) => void;
};
export type OutboxSend = (
    change: PreferenceChange,
    leaving: boolean
) => Promise<AccountPreferences>;

const KEPT = 'preferences:pending';

/**
 * The signed-in person's changes not yet stored on their account (decision 105). Changes merge
 * into one pending change, sent one request at a time. Leaving the page (hiding or closing it)
 * sends whatever is pending at once in a request that outlives the page. Until the account has
 * stored it, the change is also kept in this tab, so a reload shows it and sends it again even if
 * the reloaded page read the account first.
 */
export function preferenceOutbox(
    owner: string,
    {
        send,
        keep,
        stored,
        failed
    }: {
        send: OutboxSend;
        keep: OutboxKeep;
        /** The account's record after a change was stored. */
        stored: (preferences: AccountPreferences) => void;
        /** A change was refused; the account's record is read again. */
        failed: () => void;
    }
) {
    let pending = restore();
    let sending = false;
    const listeners = new Set<() => void>();

    function restore(): PreferenceChange | null {
        try {
            const kept = JSON.parse(keep.getItem(KEPT) ?? 'null') as {
                owner?: unknown;
                change?: unknown;
            } | null;
            const change = PreferenceChange.safeParse(kept?.change);
            if (kept?.owner === owner && change.success) return change.data;
        } catch {
            /* An unreadable record is dropped below. */
        }
        keep.removeItem(KEPT);
        return null;
    }
    function update(next: PreferenceChange | null) {
        pending = next;
        if (pending) keep.setItem(KEPT, JSON.stringify({ owner, change: pending }));
        else keep.removeItem(KEPT);
        for (const listener of listeners) listener();
    }
    function transmit(change: PreferenceChange, leaving: boolean) {
        return send(change, leaving).then(
            (preferences) => {
                update(pending && undeliveredPart(pending, change));
                stored(preferences);
            },
            () => {
                update(pending && undeliveredPart(pending, change));
                failed();
            }
        );
    }
    function deliver() {
        if (sending || !pending) return;
        sending = true;
        void transmit(pending, false).finally(() => {
            sending = false;
            deliver();
        });
    }
    return {
        pending: () => pending,
        subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        change: (change: PreferenceChange) => {
            update(pending ? mergePreferenceChanges(pending, change) : change);
            deliver();
        },
        deliver,
        /** The page is being hidden or closed: send everything pending now. */
        leave: () => {
            if (pending) void transmit(pending, true);
        }
    };
}
export type PreferenceOutbox = ReturnType<typeof preferenceOutbox>;
