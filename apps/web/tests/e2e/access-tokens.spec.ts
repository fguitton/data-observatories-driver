import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { ObjectId, type Db } from 'mongodb';

import {
    TOKEN_MAX_DAYS_DEFAULT,
    issueAccessToken,
    type StoredAccessToken
} from '../../src/server/accessTokens';
import { gitEnvironment, makeAccessToken } from '../support/accessToken';
import { actorStorageState, readHarnessManifest } from '../support/harness';
import { expect, test, type Page, type Request } from '../support/test';

const run = promisify(execFile);
const editor = () => readHarnessManifest().actors.user_editor;

/* oxlint-disable repo/no-direct-db-collection -- Playwright has no in-process gateway. */
const tokens = (db: Db) => db.collection<StoredAccessToken>('accessTokens');
const audits = (db: Db) => db.collection('audits');

/** A project of the editor's own, so a first clone creates its first version and no other's. */
async function freshProject(db: Db) {
    const projects = db.collection('projects');
    const template = await projects.findOne({
        _id: new ObjectId(readHarnessManifest().fixtures.privateProjectId)
    });
    if (!template) throw Error('Missing the private project fixture');
    const id = new ObjectId();
    await projects.insertOne({ ...template, _id: id, name: 'Tokens ' + id });
    return String(id);
}
/* oxlint-enable repo/no-direct-db-collection */

/** Runs Git against a project with the given credentials; true when Git accepted them. */
async function gitAccepts(page: Page, args: string[], email: string, token: string, cwd: string) {
    const url = new URL(page.url()).origin;
    try {
        await run(
            'git',
            args.map((a) => a.replace('{origin}', url)),
            {
                cwd,
                env: gitEnvironment(email, token)
            }
        );
        return true;
    } catch {
        return false;
    }
}

// PLT-25, PLT-26 and PLT-81: Git signs in with a personal access token, made on Access tokens.
test.describe('Access tokens', () => {
    test.use({ storageState: actorStorageState('user_editor') });

    test('a person makes a token, clones with it, and an expired or revoked token is refused', async ({
        page,
        harnessDatabase: db
    }) => {
        test.setTimeout(90_000);
        const me = editor();
        await tokens(db).deleteMany({ owner: me.id });
        const project = await freshProject(db);
        const remote = '{origin}/api/projects/' + project + '/git';
        const root = await mkdtemp(join(tmpdir(), 'vizzy-tokens-'));
        try {
            // The one-hour project passwords are gone.
            const old = await page.request.post('/api/projects/' + project + '/workspace/token', {
                headers: { 'x-vizzy-workspace': '1' }
            });
            expect(old.ok()).toBe(false);

            await page.goto('/quarry');
            await page.getByRole('button', { name: /^Account: / }).click();
            await page.getByRole('menuitem', { name: 'Access tokens' }).click();
            await expect(page).toHaveURL(/\/account\/tokens$/);
            await expect(page.getByRole('heading', { name: 'No access tokens' })).toBeVisible();

            const token = await makeAccessToken(page, 'Lab workstation');
            expect(token).toMatch(/^vzt_[a-f0-9]{24}_[a-f0-9]{64}$/);
            const list = page.getByRole('table', { name: 'Your access tokens' });
            const row = list.getByRole('row', { name: /Lab workstation/ });
            await expect(row).toContainText('vzt_••••' + token.slice(-4));
            await expect(row).toContainText('All you can edit');
            await expect(row).toContainText('Push to branches');
            await expect(row).toContainText('Never');
            // Only the hash is kept.
            const stored = await tokens(db).findOne({ owner: me.id, name: 'Lab workstation' });
            expect(JSON.stringify(stored)).not.toContain(token.slice(4));

            // Git clones with the email and the token, and the use shows as Last used.
            const clone = join(root, 'clone');
            expect(await gitAccepts(page, ['clone', remote, clone], me.email, token, root)).toBe(
                true
            );
            expect(await readdir(clone)).toContain('package.json');
            await page.reload();
            await expect(row).not.toContainText('Never');
            // The token is the person's: another username with it is refused.
            expect(
                await gitAccepts(page, ['ls-remote', remote], 'viewer@test.local', token, root)
            ).toBe(false);

            // An expired token is refused, says Expired, and the refusal is in Activity.
            const old2 = await makeAccessToken(page, 'Old laptop');
            await tokens(db).updateOne(
                { owner: me.id, name: 'Old laptop' },
                { $set: { expires: new Date(Date.now() - 1000) } }
            );
            expect(await gitAccepts(page, ['ls-remote', remote], me.email, old2, root)).toBe(false);
            await page.reload();
            await expect(list.getByRole('row', { name: /Old laptop/ })).toContainText('Expired');
            await expect
                .poll(() =>
                    audits(db).countDocuments({
                        action: 'ACCESS_TOKEN_REFUSED',
                        reasonCode: 'TOKEN_EXPIRED',
                        actorId: 'user:' + me.email
                    })
                )
                .toBeGreaterThan(0);

            // An expiry longer than the maximum is refused by the server.
            await page.getByRole('button', { name: 'New token' }).first().click();
            const dialog = page.getByRole('dialog', { name: 'New access token' });
            await dialog.getByLabel('Name').fill('Too long');
            await expect(dialog.getByText('Up to 90 days, set by administrators.')).toBeVisible();
            await expect(dialog.getByLabel('Expires after, in days')).toHaveValue('30');
            await dialog.getByLabel('Expires after, in days').fill('91');
            await dialog.getByRole('button', { name: 'Create token' }).click();
            await expect(dialog.getByRole('alert')).toHaveText('Choose from 1 to 90 days.');
            await dialog.getByRole('button', { name: 'Cancel' }).click();
            expect(await tokens(db).countDocuments({ owner: me.id, name: 'Too long' })).toBe(0);

            // Renewing keeps the secret, so Git keeps working, and moves the expiry later.
            const before = (await tokens(db).findOne({ owner: me.id, name: 'Lab workstation' }))!
                .expires;
            await row.getByRole('button', { name: 'Renew Lab workstation' }).click();
            const renew = page.getByRole('dialog', { name: 'Renew Lab workstation' });
            await renew.getByLabel('Add days').fill('20');
            await renew.getByRole('button', { name: 'Renew' }).click();
            await expect(page.getByText(/^Renewed until /)).toBeVisible();
            const after = (await tokens(db).findOne({ owner: me.id, name: 'Lab workstation' }))!
                .expires;
            expect(after.getTime() - before.getTime()).toBe(20 * 86_400_000);
            expect(await gitAccepts(page, ['ls-remote', remote], me.email, token, root)).toBe(true);
            // An expired token offers no Renew: its owner makes a new one.
            await expect(list.getByRole('button', { name: 'Renew Old laptop' })).toHaveCount(0);

            // Revoking on the page stops Git at once.
            await row.getByRole('button', { name: 'Revoke Lab workstation' }).click();
            await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click();
            await expect(page.getByText('Lab workstation revoked')).toBeVisible();
            await expect(row).toHaveCount(0);
            expect(await gitAccepts(page, ['ls-remote', remote], me.email, token, root)).toBe(
                false
            );
            for (const [action, reason] of [
                ['ACCESS_TOKEN_CREATED', null],
                ['ACCESS_TOKEN_REVOKED', null],
                ['ACCESS_TOKEN_RENEWED', null],
                ['ACCESS_TOKEN_REFUSED', 'TOKEN_REVOKED']
            ] as const)
                expect(
                    await audits(db).countDocuments({
                        action,
                        actorId: 'user:' + me.email,
                        ...(reason ? { reasonCode: reason } : {})
                    })
                ).toBeGreaterThan(0);
        } finally {
            await rm(root, { recursive: true, force: true });
            await tokens(db).deleteMany({ owner: me.id });
        }
    });

    test('a read token cannot push, and a one-project token opens only that project', async ({
        page,
        harnessDatabase: db
    }) => {
        const me = editor();
        const [project, other] = [await freshProject(db), await freshProject(db)];
        const issue = (scope: 'read' | 'push', only: string | null) =>
            issueAccessToken(
                tokens(db),
                { owner: me.id, name: 'Scoped ' + scope, project: only, scope, days: 30 },
                TOKEN_MAX_DAYS_DEFAULT
            );
        const [read, single] = [await issue('read', null), await issue('push', project)];
        try {
            const refs = (id: string, service: string, token: string) =>
                page.request.get(`/api/projects/${id}/git/info/refs?service=git-${service}`, {
                    headers: {
                        authorization:
                            'Basic ' + Buffer.from(me.email + ':' + token).toString('base64')
                    }
                });
            expect((await refs(project, 'upload-pack', read.token)).status()).toBe(200);
            expect((await refs(project, 'receive-pack', read.token)).status()).toBe(403);
            expect((await refs(project, 'receive-pack', single.token)).status()).toBe(200);
            expect((await refs(other, 'upload-pack', single.token)).status()).toBe(403);
        } finally {
            await tokens(db).deleteMany({ owner: me.id });
        }
    });
});

test.describe('Access tokens in People', () => {
    test.use({ storageState: actorStorageState('user_admin') });

    test('an administrator revokes a person’s tokens, and an operator may not', async ({
        page,
        browser,
        harnessDatabase: db
    }) => {
        const person = editor();
        await tokens(db).deleteMany({ owner: person.id });
        const project = await freshProject(db);
        const issue = (name: string) =>
            issueAccessToken(
                tokens(db),
                { owner: person.id, name, project: null, scope: 'push', days: 90 },
                TOKEN_MAX_DAYS_DEFAULT
            );
        const [desk, laptop, phone] = [
            await issue('Desk computer'),
            await issue('Laptop'),
            await issue('Phone')
        ];
        const gitStatus = (token: string) =>
            page.request
                .get(`/api/projects/${project}/git/info/refs?service=git-upload-pack`, {
                    headers: {
                        authorization:
                            'Basic ' + Buffer.from(person.email + ':' + token).toString('base64')
                    }
                })
                .then((r) => r.status());
        // The administrator's server calls, replayed below as an operator.
        const calls: Request[] = [];
        page.on('request', (r) => {
            if (r.url().includes('/_serverFn/')) calls.push(r);
        });
        try {
            await page.goto('/admin/users');
            await page.getByRole('button', { name: 'Actions for Editor Test' }).click();
            await page.getByRole('menuitem', { name: 'Access tokens' }).click();
            const dialog = page.getByRole('dialog', { name: 'Editor Test’s access tokens' });
            const row = dialog.getByRole('row', { name: /Desk computer/ });
            await expect(row).toContainText('vzt_••••' + desk.token.slice(-4));
            await row.getByRole('button', { name: 'Revoke Desk computer' }).click();
            await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click();
            await expect(dialog.getByRole('row', { name: /Laptop/ })).toBeVisible();
            await expect(row).toHaveCount(0);
            await expect
                .poll(async () => (await tokens(db).findOne({ _id: desk.row.id }))?.revokedBy)
                .toBe(readHarnessManifest().actors.user_admin.email);
            expect(await gitStatus(desk.token)).toBe(401);

            // An operator has no token powers: listing or revoking someone's tokens is refused.
            const list = calls.find(
                (r) => r.method() === 'GET' && decodeURIComponent(r.url()).includes(person.id)
            );
            const revoke = calls.find(
                (r) => r.method() === 'POST' && (r.postData() ?? '').includes(desk.row.id)
            );
            expect(list && revoke).toBeTruthy();
            const operator = await browser.newContext({
                storageState: actorStorageState('user_operator')
            });
            const headers = async (r: Request) =>
                Object.fromEntries(
                    Object.entries(await r.allHeaders()).filter(
                        ([name]) =>
                            !['cookie', 'content-length'].includes(name) && !name.startsWith(':')
                    )
                );
            const listed = await operator.request.get(list!.url(), {
                headers: await headers(list!)
            });
            expect(listed.status()).toBe(403);
            expect(await listed.text()).not.toContain('Laptop');
            const revoked = await operator.request.post(revoke!.url(), {
                headers: await headers(revoke!),
                data: revoke!.postData()!.replace(desk.row.id, laptop.row.id)
            });
            expect(revoked.status()).toBe(403);
            await operator.close();
            expect(await tokens(db).findOne({ _id: laptop.row.id })).toMatchObject({
                revoked: null
            });
            expect(await gitStatus(laptop.token)).toBe(200);

            // Revoke all stops every remaining token.
            await dialog.getByRole('button', { name: 'Revoke all' }).click();
            const confirm = page.getByRole('alertdialog', {
                name: 'Revoke all of Editor Test’s tokens?'
            });
            await confirm.getByRole('button', { name: 'Revoke all' }).click();
            await expect(dialog.getByRole('heading', { name: 'No access tokens' })).toBeVisible();
            expect(await gitStatus(laptop.token)).toBe(401);
            expect(await gitStatus(phone.token)).toBe(401);
            expect(await tokens(db).countDocuments({ owner: person.id, revoked: null })).toBe(0);
        } finally {
            await tokens(db).deleteMany({ owner: person.id });
        }
    });

    test('an administrator sets the longest lifetime, and people see it', async ({
        page,
        browser,
        harnessDatabase: db
    }) => {
        // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no gateway.
        const config = db.collection<{ key: string }>('config');
        try {
            await page.goto('/admin/settings/sign-in');
            const field = page
                .locator('li')
                .filter({ has: page.locator('#setting-auth-tokenMaxDays') });
            await expect(field).toContainText('Longest access token');
            await field.locator('#setting-auth-tokenMaxDays').fill('400');
            await field.getByRole('button', { name: 'Save' }).click();
            await expect(page.getByText('Use a whole number of days from 1 to 365')).toBeVisible();
            await field.locator('#setting-auth-tokenMaxDays').fill('120');
            await field.getByRole('button', { name: 'Save' }).click();
            await expect(page.getByText('Setting saved')).toBeVisible();
            expect(
                await audits(db).countDocuments({
                    action: 'ADMIN_CONFIG_UPDATED',
                    resourceId: 'auth.tokenMaxDays'
                })
            ).toBeGreaterThan(0);

            const person = await browser.newContext({
                storageState: actorStorageState('user_editor')
            });
            const tab = await person.newPage();
            await tab.goto('/account/tokens');
            await tab.getByRole('button', { name: 'New token' }).first().click();
            await expect(
                tab
                    .getByRole('dialog', { name: 'New access token' })
                    .getByText('Up to 120 days, set by administrators.')
            ).toBeVisible();
            await person.close();
        } finally {
            await config.deleteOne({ key: 'auth.tokenMaxDays' });
        }
    });
});
