import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

// Decision 111 (PLT-01): an address on an allowed domain gets a User account when it first signs
// in; anyone else signs in only once an operator or administrator has added them in People.
// Administrators keep the list in Settings. Against the real sign-in and a real database
// (LIBRARY_TEST_MONGO).
const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');
// The auth and server modules bind to the database when first imported, and other files in a
// whole run import them without one, so these tests run in their own process.
const isolated = Bun.argv.includes(import.meta.path);
const run = test.skipIf(!uri || !isolated);
test.skipIf(!uri || isolated)(
    'allowed domains decide who gets an account (in their own process)',
    () => {
        const child = Bun.spawnSync(
            [process.execPath, 'test', '--conditions=production', import.meta.path],
            { stderr: 'pipe' }
        );
        const report = child.stderr.toString();
        expect(report).toMatch(/ 5 pass/);
        expect(report).toContain(' 0 fail');
        expect(child.exitCode).toBe(0);
    },
    120_000
);

const administrator = { email: 'admin@example.test', role: 'admin' as const };
const operator = { email: 'operator@example.test', role: 'operator' as const };

let modules: {
    auth: (typeof import('@repo/auth/auth'))['auth'];
    admin: typeof import('../../src/server/admin');
    people: typeof import('../../src/server/people');
    signIn: typeof import('@repo/db/sign-in');
    db: (typeof import('@repo/db'))['db'];
};

beforeAll(async () => {
    if (!uri || !isolated) return;
    const url = new URL(uri);
    url.pathname = '/allowed_domains_' + crypto.randomUUID().replaceAll('-', '');
    process.env.SERVER_DATABASE_URL = url.toString();
    modules = {
        auth: (await import('@repo/auth/auth')).auth,
        admin: await import('../../src/server/admin'),
        people: await import('../../src/server/people'),
        signIn: await import('@repo/db/sign-in'),
        db: (await import('@repo/db')).db
    };
    await modules.admin.adminSetConfig({
        key: modules.signIn.ALLOWED_DOMAINS_KEY,
        value: 'college.example.ac.uk',
        actor: administrator
    });
});

afterAll(async () => {
    if (!uri || !isolated) return;
    await modules.db.dropDatabase();
});

// oxlint-disable-next-line repo/no-direct-db-collection -- Reads the disposable database.
const users = () => modules.db.collection('user');
// oxlint-disable-next-line repo/no-direct-db-collection -- Reads the disposable database.
const audits = () => modules.db.collection('audits');

/** Asks for a code, then signs in with one, as the sign-in page does. */
async function signIn(email: string) {
    await modules.auth.api.sendVerificationOTP({ body: { email, type: 'sign-in' } });
    const otp = await modules.auth.api.createVerificationOTP({
        body: { email, type: 'sign-in' }
    });
    return modules.auth.api.signInEmailOTP({ body: { email, otp } });
}

/** The error's message, or 'done'. */
const failure = (work: Promise<unknown>) =>
    work.then(
        () => 'done',
        (error: Error) => error.message
    );

/** The refusal's code and words, or 'signed in'. */
const outcome = (work: Promise<unknown>) =>
    work.then(
        () => 'signed in',
        (error: { body?: { code?: string; message?: string } }) =>
            `${error.body?.code}: ${error.body?.message}`
    );

describe('who can get an account', () => {
    run('an address on an allowed domain gets a User account on first sign-in', async () => {
        expect(await users().countDocuments({ email: 'new@college.example.ac.uk' })).toBe(0);
        const result = await signIn('New@College.example.ac.uk');
        expect(result.user.email).toBe('new@college.example.ac.uk');
        const stored = await users().findOne({ email: 'new@college.example.ac.uk' });
        expect(stored?.role).toBe('user');
    });

    run(
        'anyone else is refused with the words to ask an operator, and gets no account',
        async () => {
            const refused = `NOT_ADDED: ${modules.signIn.NOT_ADDED.message}`;
            expect(modules.signIn.NOT_ADDED.message).toContain('Ask an operator to add you.');
            // No code is sent, and a code made by other means does not make an account either.
            expect(
                await outcome(
                    modules.auth.api.sendVerificationOTP({
                        body: { email: 'stranger@elsewhere.example', type: 'sign-in' }
                    })
                )
            ).toBe(refused);
            const otp = await modules.auth.api.createVerificationOTP({
                body: { email: 'stranger@elsewhere.example', type: 'sign-in' }
            });
            expect(
                await outcome(
                    modules.auth.api.signInEmailOTP({
                        body: { email: 'stranger@elsewhere.example', otp }
                    })
                )
            ).toBe(refused);
            // A domain that only ends like an allowed one is not on the list.
            expect(await outcome(signIn('someone@example.ac.uk'))).toBe(refused);
            expect(await users().countDocuments({ email: /elsewhere|@example\.ac\.uk$/ })).toBe(0);
        }
    );

    run('someone an operator added in People signs in from any domain', async () => {
        const email = 'visitor@elsewhere.example';
        expect(await outcome(signIn(email))).toStartWith('NOT_ADDED');
        const accounts = (await modules.auth.$context).internalAdapter;
        // A User cannot add people; an operator can.
        expect(await failure(modules.people.addPerson({ role: 'user' }, email, accounts))).toBe(
            'Forbidden'
        );
        const added = await modules.people.addPerson(
            operator,
            ' Visitor@Elsewhere.example ',
            accounts
        );
        expect(added).toMatchObject({ email, role: 'user' });
        expect(await failure(modules.people.addPerson(operator, email, accounts))).toBe(
            `${email} already has an account.`
        );
        expect(await outcome(signIn(email))).toBe('signed in');
        expect(await users().countDocuments({ email })).toBe(1);
    });

    run('only administrators change the list, and each change is in Activity', async () => {
        const key = modules.signIn.ALLOWED_DOMAINS_KEY;
        const changes = () =>
            audits().find({ action: 'ADMIN_CONFIG_UPDATED', resourceId: key }).toArray();
        const before = await changes();
        expect(
            await failure(
                modules.admin.adminSetConfig({ key, value: 'elsewhere.example', actor: operator })
            )
        ).toBe('Only administrators can change settings.');
        expect(await changes()).toHaveLength(before.length);
        expect(
            await failure(
                modules.admin.adminSetConfig({ key, value: 'not a domain', actor: administrator })
            )
        ).toBe('“not” isn’t a domain. Use a name like example.ac.uk.');
        await modules.admin.adminSetConfig({
            key,
            value: 'College.example.ac.uk, @lab.example.org',
            actor: administrator
        });
        const listed = await modules.admin.adminListConfig();
        expect(listed.find((field) => field.key === key)?.value).toEqual([
            'college.example.ac.uk',
            'lab.example.org'
        ]);
        const after = await changes();
        expect(after).toHaveLength(before.length + 1);
        expect(after.at(-1)).toMatchObject({ actorId: administrator.email, outcome: 'success' });
        expect(await outcome(signIn('first@lab.example.org'))).toBe('signed in');
    });

    run('an empty list lets in only people who already have an account', async () => {
        const key = modules.signIn.ALLOWED_DOMAINS_KEY;
        await modules.admin.adminSetConfig({ key, value: '', actor: administrator });
        expect(await outcome(signIn('second@lab.example.org'))).toStartWith('NOT_ADDED');
        expect(await outcome(signIn('first@lab.example.org'))).toBe('signed in');
        expect(await outcome(signIn('new@college.example.ac.uk'))).toBe('signed in');
    });
});
