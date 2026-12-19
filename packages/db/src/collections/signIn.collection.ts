import type { Db } from 'mongodb';

import {
    ALLOWED_DOMAINS_KEY,
    FIRST_ADMIN_EMAIL_KEY,
    allowedDomainsOf,
    emailDomain,
    normalizeEmail
} from '../signIn';

/**
 * Whether an address may be sent a sign-in code and sign in (decision 111): it has an account
 * (added in People, or made at an earlier sign-in), its domain is on the allowed list, or it is the
 * address that set Vizzy up and no administrator exists yet.
 */
export async function maySignIn(db: Db, address: string): Promise<boolean> {
    const email = normalizeEmail(address);
    if (!email) return false;
    const users = db.collection('user');
    const config = db.collection<{ key: string; value?: unknown }>('config');
    if (await users.findOne({ email }, { projection: { _id: 1 } })) return true;
    const allowed = await config.findOne({ key: ALLOWED_DOMAINS_KEY });
    if (allowedDomainsOf(allowed?.value).includes(emailDomain(email))) return true;
    const claim = await config.findOne({ key: FIRST_ADMIN_EMAIL_KEY });
    return (
        typeof claim?.value === 'string' &&
        normalizeEmail(claim.value) === email &&
        !(await users.findOne({ role: 'admin' }, { projection: { _id: 1 } }))
    );
}
