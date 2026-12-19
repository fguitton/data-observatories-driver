/**
 * Who can get an account (decision 111, PLT-01): an address on an allowed domain gets a User
 * account when it first signs in; anyone else is added in People by an operator or administrator.
 * Administrators keep the list of allowed domains in Settings. An empty list admits only people
 * added in People.
 */

/** The configuration key that holds the allowed domains, as a list of lower-case names. */
export const ALLOWED_DOMAINS_KEY = 'auth.allowedDomains';

/** The address that set Vizzy up, which may sign in until an administrator exists. */
export const FIRST_ADMIN_EMAIL_KEY = 'bootstrap.firstAdminEmail';

/** The refusal for an address that is neither on an allowed domain nor added in People. */
export const NOT_ADDED = {
    code: 'NOT_ADDED',
    message: 'This address can’t sign in to Vizzy yet. Ask an operator to add you.'
} as const;

export function normalizeEmail(email: string) {
    return email.trim().toLowerCase();
}

/** The part after the last @, lower case; empty when there is none. */
export function emailDomain(email: string) {
    const normalized = normalizeEmail(email);
    const at = normalized.lastIndexOf('@');
    return at < 0 ? '' : normalized.slice(at + 1);
}

const DOMAIN =
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * The list as an administrator types it: names separated by commas, spaces or new lines, with or
 * without a leading @. Empty text is an empty list.
 */
export function parseAllowedDomains(text: string): string[] {
    const domains = new Set<string>();
    for (const part of text.split(/[\s,;]+/)) {
        const name = part.trim().toLowerCase().replace(/^@/, '');
        if (!name) continue;
        if (!DOMAIN.test(name))
            throw new Error(`“${part.trim()}” isn’t a domain. Use a name like example.ac.uk.`);
        domains.add(name);
    }
    return [...domains];
}

/** The stored list, or none: anything else stored under the key admits no one. */
export function allowedDomainsOf(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((d): d is string => typeof d === 'string') : [];
}
