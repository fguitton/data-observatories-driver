import { isDeepStrictEqual } from 'node:util';

import type { Document } from 'mongodb';
/** The 90-day expiry index audits once had; the index setup removes it (decision 62). */
export const EXPIRY_INDEX = 'audits_expireAt_ttl';

export function auditExpiryPlan(indexes: Document[]) {
    const failures: string[] = [];
    let retire = false;
    for (const index of indexes) {
        if (index.name === EXPIRY_INDEX) {
            if (
                !isDeepStrictEqual(index.key, { expireAt: 1 }) ||
                index.expireAfterSeconds !== 0 ||
                index.partialFilterExpression ||
                index.sparse ||
                index.unique ||
                index.collation
            )
                failures.push('Unexpected audit expiry index ' + index.name);
            else retire = true;
        } else if (index.expireAfterSeconds !== undefined)
            failures.push('Review custom audit expiry index ' + index.name);
    }
    return { retire, failures };
}
