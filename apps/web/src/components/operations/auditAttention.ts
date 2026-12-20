import type { AuditFailureSignal } from '~/server/auditFailures';

import type { AttentionItem } from './wallAttention';

/** Shown under Needs attention when the lost audit entries could not be checked. */
export const AUDIT_FAILED = 'Could not check for lost audit entries';

/**
 * Activity's part of Needs attention (OPS-44): audit entries a gateway could not write, counted
 * across every gateway since someone last marked them as seen. The actions themselves went ahead.
 */
export function auditAttention(
    signal: AuditFailureSignal | undefined,
    failed: boolean
): AttentionItem[] {
    if (failed)
        return [
            {
                id: 'audit:failed',
                group: 'activity',
                level: 'warn',
                title: AUDIT_FAILED,
                body: 'Audit entries that could not be written may be missing from this list.'
            }
        ];
    if (!signal?.count) return [];
    const one = signal.count === 1;
    return [
        {
            id: 'audit:lost',
            group: 'activity',
            level: 'error',
            title: `${signal.count} audit ${one ? 'entry' : 'entries'} could not be written`,
            body: `The ${one ? 'action' : 'actions'} went ahead, but Activity has no record of ${one ? 'it' : 'them'}. The gateway log names each one.`,
            since: { text: 'The first was lost', at: signal.since },
            clear: true
        }
    ];
}
