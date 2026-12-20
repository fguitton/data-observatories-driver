import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import type { Collection } from 'mongodb';

/**
 * Personal access tokens for Git over HTTPS (PLT-25). A person makes one per computer and names it.
 * The secret is shown once; only its SHA-256 is kept, beside the last four characters for the list.
 * A token carries identity and scope only: Git still checks the person's access to the project on
 * every request. Revoked tokens are kept, with when and by whom, and Git refuses them.
 */
export type TokenScope = 'push' | 'read';
export const TOKEN_SCOPES = ['push', 'read'] as const;

/**
 * How long a token may last: administrators set the maximum in Settings (A07), 90 days unless set,
 * never more than 365. A person picks up to that maximum, 30 days unless they pick otherwise.
 */
export const TOKEN_MAX_DAYS_KEY = 'auth.tokenMaxDays';
export const TOKEN_MAX_DAYS_DEFAULT = 90;
export const TOKEN_MAX_DAYS_LIMIT = 365;
export const DEFAULT_TOKEN_LIFETIME = 30;

/** The stored maximum, or the default when it is not set or not a whole number in range. */
export function tokenMaxDays(stored: unknown) {
    return typeof stored === 'number' &&
        Number.isInteger(stored) &&
        stored >= 1 &&
        stored <= TOKEN_MAX_DAYS_LIMIT
        ? stored
        : TOKEN_MAX_DAYS_DEFAULT;
}

/** The days a person asked for, refused unless a whole number from 1 to the maximum. */
function lifetime(days: number, maxDays: number) {
    if (!Number.isInteger(days) || days < 1 || days > maxDays)
        throw new Error(`Choose from 1 to ${maxDays} days.`);
    return days;
}
export const TOKEN_NAME_MAX = 80;

export type StoredAccessToken = {
    _id: string;
    /** The owner's account id. */
    owner: string;
    name: string;
    /** SHA-256 of the whole token, hex. */
    hash: string;
    last4: string;
    /** One project, or null for every project the owner can edit. */
    project: string | null;
    scope: TokenScope;
    created: Date;
    expires: Date;
    lastUsed: Date | null;
    revoked: Date | null;
    revokedBy: string | null;
};
export type AccessTokenStore = Pick<
    Collection<StoredAccessToken>,
    'insertOne' | 'findOne' | 'find' | 'updateOne' | 'updateMany'
>;

/** What the owner and staff see of a token: never its hash. */
export type AccessTokenRow = {
    id: string;
    name: string;
    last4: string;
    project: string | null;
    scope: TokenScope;
    created: string;
    expires: string;
    lastUsed: string | null;
    expired: boolean;
};

const PREFIX = 'vzt_';
const SHAPE = /^vzt_([a-f0-9]{24})_([a-f0-9]{64})$/;
const DAY = 86_400_000;

const hashOf = (token: string) => createHash('sha256').update(token).digest();

export function tokenName(name: string) {
    const clean = name.replace(/\s+/g, ' ').trim();
    if (!clean) throw new Error('Name the token, for example after the computer.');
    if (clean.length > TOKEN_NAME_MAX)
        throw new Error(`Use a name of up to ${TOKEN_NAME_MAX} characters.`);
    return clean;
}

/** Makes a token. The returned secret is the only copy: it is never stored or shown again. */
export async function issueAccessToken(
    store: AccessTokenStore,
    input: {
        owner: string;
        name: string;
        project: string | null;
        scope: TokenScope;
        days: number;
    },
    maxDays: number,
    now = new Date()
) {
    const days = lifetime(input.days, maxDays);
    if (!TOKEN_SCOPES.includes(input.scope)) throw new Error('Choose a scope.');
    const id = randomBytes(12).toString('hex');
    const secret = randomBytes(32).toString('hex');
    const token = PREFIX + id + '_' + secret;
    const stored: StoredAccessToken = {
        _id: id,
        owner: input.owner,
        name: tokenName(input.name),
        hash: hashOf(token).toString('hex'),
        last4: secret.slice(-4),
        project: input.project,
        scope: input.scope,
        created: now,
        expires: new Date(now.getTime() + days * DAY),
        lastUsed: null,
        revoked: null,
        revokedBy: null
    };
    await store.insertOne(stored);
    return { token, row: rowOf(stored, now) };
}

export type TokenCheck =
    | { ok: true; token: StoredAccessToken }
    | { ok: false; reason: 'unknown' }
    | { ok: false; reason: 'expired' | 'revoked'; token: StoredAccessToken };

/**
 * Checks a presented token. Its id finds the record; the hashes are compared in constant time.
 * A token that does not match is unknown, whatever its id names.
 */
export async function verifyAccessToken(
    store: AccessTokenStore,
    presented: string,
    now = new Date()
): Promise<TokenCheck> {
    const match = SHAPE.exec(presented);
    if (!match) return { ok: false, reason: 'unknown' };
    const stored = await store.findOne({ _id: match[1]! });
    if (!stored || !/^[a-f0-9]{64}$/.test(stored.hash)) return { ok: false, reason: 'unknown' };
    if (!timingSafeEqual(hashOf(presented), Buffer.from(stored.hash, 'hex')))
        return { ok: false, reason: 'unknown' };
    if (stored.revoked) return { ok: false, reason: 'revoked', token: stored };
    if (stored.expires.getTime() <= now.getTime())
        return { ok: false, reason: 'expired', token: stored };
    return { ok: true, token: stored };
}

/** Records a use of a token that Git accepted. */
export async function markAccessTokenUsed(store: AccessTokenStore, id: string, now = new Date()) {
    await store.updateOne({ _id: id, revoked: null }, { $set: { lastUsed: now } });
}

function rowOf(t: StoredAccessToken, now: Date): AccessTokenRow {
    return {
        id: t._id,
        name: t.name,
        last4: t.last4,
        project: t.project,
        scope: t.scope,
        created: t.created.toISOString(),
        expires: t.expires.toISOString(),
        lastUsed: t.lastUsed ? t.lastUsed.toISOString() : null,
        expired: t.expires.getTime() <= now.getTime()
    };
}

/** A person's tokens that are not revoked, newest first; expired ones stay listed as expired. */
export async function listAccessTokens(store: AccessTokenStore, owner: string, now = new Date()) {
    const tokens = await store.find({ owner, revoked: null }, { sort: { created: -1 } }).toArray();
    return tokens.map((t) => rowOf(t, now));
}

/**
 * Revokes one token. `owner` limits it to that person's tokens (the owner revoking their own);
 * staff pass the person they chose. Returns the revoked token, or null if there was none to revoke.
 */
export async function revokeAccessToken(
    store: AccessTokenStore,
    input: { id: string; owner: string; by: string },
    now = new Date()
) {
    const token = await store.findOne({ _id: input.id, owner: input.owner, revoked: null });
    if (!token) return null;
    const written = await store.updateOne(
        { _id: token._id, revoked: null },
        { $set: { revoked: now, revokedBy: input.by } }
    );
    return written.modifiedCount ? token : null;
}

/** Revokes every token a person holds, for a revoke-all or a suspension. Returns how many. */
export async function revokeAllAccessTokens(
    store: AccessTokenStore,
    input: { owner: string; by: string },
    now = new Date()
) {
    const written = await store.updateMany(
        { owner: input.owner, revoked: null },
        { $set: { revoked: now, revokedBy: input.by } }
    );
    return written.modifiedCount;
}

/**
 * Renews a current token (PLT-27): its expiry moves later by the days asked for, but never past
 * the maximum counted from today. The secret stays, so Git keeps working. An expired or revoked
 * token cannot be renewed: its owner makes a new one.
 */
export async function renewAccessToken(
    store: AccessTokenStore,
    input: { id: string; owner: string; days: number },
    maxDays: number,
    now = new Date()
) {
    const days = lifetime(input.days, maxDays);
    const token = await store.findOne({ _id: input.id, owner: input.owner, revoked: null });
    if (!token) throw new Error('This token is revoked. Make a new one.');
    if (token.expires.getTime() <= now.getTime())
        throw new Error('This token has expired. Make a new one.');
    const expires = new Date(
        Math.min(token.expires.getTime() + days * DAY, now.getTime() + maxDays * DAY)
    );
    if (expires.getTime() <= token.expires.getTime())
        throw new Error(`It already lasts the longest allowed, ${maxDays} days from today.`);
    const written = await store.updateOne(
        { _id: token._id, revoked: null, expires: token.expires },
        { $set: { expires } }
    );
    if (!written.modifiedCount) throw new Error('This token changed. Reload the list.');
    return rowOf({ ...token, expires }, now);
}
