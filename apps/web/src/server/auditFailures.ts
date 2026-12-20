import type { Collection } from 'mongodb';

/** The one record of audit entries that could not be written, shared by every gateway (OPS-44). */
export const AUDIT_FAILURES = 'auditWriteFailures';
const KEY = 'audit';

export type AuditFailures = {
    _id: typeof KEY;
    /** Entries lost since the record was last cleared. */
    count: number;
    /** When the first of them was lost. */
    since: number;
    /** When the latest was lost. */
    last: number;
};
export type AuditFailureSignal = { count: number; since: number } | null;

type Losses = Omit<AuditFailures, '_id'>;
const merge = (a: Losses | null, b: Losses): Losses =>
    a
        ? {
              count: a.count + b.count,
              since: Math.min(a.since, b.since),
              last: Math.max(a.last, b.last)
          }
        : b;

/**
 * Counts audit entries a gateway could not write outside a transaction (OPS-44). Each failure is
 * counted in this process first, then added to the shared record. When the database is the cause,
 * the count waits here and is added once a later write reaches it, so a gateway that recovers still
 * reports what it lost. The original action never fails because of this.
 */
export function auditFailureCounter(store: () => Collection<AuditFailures>) {
    let pending: Losses | null = null;
    return {
        /** Count one lost entry and try to add it to the shared record. */
        record(at = Date.now()) {
            pending = merge(pending, { count: 1, since: at, last: at });
            return this.flush();
        },
        /** Add the failures counted here to the shared record; keep them if that fails too. */
        async flush() {
            const batch = pending;
            if (!batch) return;
            pending = null;
            try {
                await store().updateOne(
                    { _id: KEY },
                    {
                        $inc: { count: batch.count },
                        $min: { since: batch.since },
                        $max: { last: batch.last }
                    },
                    { upsert: true }
                );
            } catch {
                pending = merge(pending as Losses | null, batch);
            }
        },
        get pending() {
            return pending?.count ?? 0;
        }
    };
}

/** What Needs attention shows: how many entries were lost and since when, or nothing. */
export async function auditFailureSignal(
    store: Collection<AuditFailures>
): Promise<AuditFailureSignal> {
    const row = await store.findOne({ _id: KEY });
    return row?.count ? { count: row.count, since: row.since } : null;
}

/**
 * Clear the record once someone has seen it. Only the count they saw is cleared: if another entry
 * was lost meanwhile, nothing changes and the new count shows instead.
 */
export async function clearAuditFailures(store: Collection<AuditFailures>, seen: number) {
    const cleared = await store.findOneAndDelete({ _id: KEY, count: seen });
    return cleared ? { count: cleared.count, since: cleared.since, last: cleared.last } : null;
}
