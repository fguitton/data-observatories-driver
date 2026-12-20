// Isolated sign-in rehearsal. Use only the loopback replica set and Mailpit test stack.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const uri = new URL(process.env.VIZZY_TEST_MONGO!);
if (uri.protocol !== 'mongodb:' || !['localhost', '127.0.0.1'].includes(uri.hostname))
    throw Error('Use a local replica set');
uri.pathname = '/first_admin_' + randomUUID().replaceAll('-', '');
const origin = 'http://localhost:39890';
Object.assign(process.env, {
    NODE_ENV: 'production',
    SERVER_DATABASE_URL: uri.href,
    VITE_BASE_URL: origin,
    SERVER_AUTH_SECRET: randomUUID(),
    SERVER_CONFIG_ENCRYPTION_KEY: randomUUID(),
    ALLOWED_HOSTS: origin,
    TRUSTED_ORIGINS: origin,
    TRUST_FORWARDED_HEADERS: 'false'
});
const { db } = await import('@repo/db');
assert.equal(db.databaseName, uri.pathname.slice(1));
const { coordinateUpgrade } = await import('@repo/db/installation-upgrade');
const { getConfigValue, setConfigValue } = await import('@repo/db/config');
const { maySignIn } = await import('@repo/db/collections');
const { auth } = await import('@repo/auth/auth');
const { signInHealth } = await import('@repo/auth/dispatch');
const boot = await import('../src/server/bootstrap');
const start = () =>
    coordinateUpgrade(db, {
        settings: process.env,
        key: process.env.SERVER_CONFIG_ENCRYPTION_KEY,
        namespace: () => undefined
    });
const email = 'first-' + randomUUID() + '@outside.example';
const post = (path: string, body: object) =>
    auth.handler(
        new Request(origin + '/api/auth/' + path, {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json' },
            body: JSON.stringify(body)
        })
    );
const send = (address: string) =>
    post('email-otp/send-verification-otp', { email: address, type: 'sign-in' });
const received = new Set<string>();
async function mail() {
    for (let attempt = 0; attempt < 50; attempt++) {
        const response = await fetch('http://127.0.0.1:29655/api/v1/messages');
        const { messages } = (await response.json()) as {
            messages: { ID: string; To: { Address: string }[]; Snippet: string }[];
        };
        const message = messages.find(
            (m) => !received.has(m.ID) && m.To.some((to) => to.Address === email)
        );
        if (message) {
            received.add(message.ID);
            const otp = message.Snippet.match(/\b\d{6}\b/)?.[0];
            assert.ok(otp);
            return otp;
        }
        await Bun.sleep(100);
    }
    throw Error('Test email did not arrive');
}
try {
    await start();
    assert.deepEqual(await getConfigValue('auth.allowedDomains'), []);
    assert.equal(await maySignIn(db, email), false);
    let code = '';
    const warn = console.warn;
    try {
        console.warn = (line: string) => {
            if (line.startsWith('[bootstrap] Setup code: ')) code = line.split(': ')[1]!;
        };
        await boot.requestBootstrapSetupCodeDisplay();
    } finally {
        console.warn = warn;
    }
    await boot.verifyBootstrapSetupCode({ code });
    await boot.submitBootstrapAdminAndSmtp({
        adminEmail: email,
        smtp: {
            host: '127.0.0.1',
            port: 29654,
            user: 'test',
            pass: 'test',
            secure: false,
            requireTLS: false,
            ignoreTLS: true,
            tlsRejectUnauthorized: true,
            tlsServername: '',
            connectionTimeoutMs: 10000,
            from: 'vizzy@outside.example'
        }
    });
    await boot.verifyBootstrapOtpAndFinalize({ otp: await mail() });
    await start();
    assert.equal(await maySignIn(db, email), true);
    assert.equal(await maySignIn(db, 'another@outside.example'), false);
    assert.equal((await send(email)).status, 200);
    assert.equal(signInHealth()?.delivered, true);
    const login = await post('sign-in/email-otp', { email, otp: await mail() });
    assert.equal(login.status, 200);
    const { user } = (await login.json()) as { user: { id: string; email: string } };
    assert.ok(
        (await boot.finalizeFirstAdminForUser({ email: user.email, userId: user.id })).promoted
    );
    await start();
    assert.deepEqual(await getConfigValue('auth.allowedDomains'), []);
    assert.equal((await send('another@outside.example')).status, 403);
    await setConfigValue({ key: 'smtp.port', value: 1, updatedBy: 'fixture' });
    assert.equal((await send(email)).status, 503);
    assert.equal(signInHealth()?.delivered, false);
    console.log(
        'PASS empty allowlist, verified first admin, restart, direct OTP, second address denied, mail outage reported'
    );
} finally {
    await db.dropDatabase();
    await db.client.close();
}
process.exit(0);
