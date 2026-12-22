// Start Studio for local development at the port bun run dev:port chose. --lan listens on every
// interface so that phones, tablets and other computers on a trusted network can reach it.
// --https serves a self-signed certificate: browsers allow the cryptography Studio needs only over
// HTTPS or at localhost, so other devices need an https:// address, here or through a proxy.
// VIZZY_DEV_ORIGINS lists, comma separated, other addresses that reach Studio, such as
// https://studio.example.org through a proxy.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';

import { localPort } from './port';

const flags = process.argv.slice(2);
const built = flags.includes('--built');
if (flags.some((f) => !['--lan', '--https', '--built'].includes(f)))
    throw Error('Unexpected Studio flag');
const lan = flags.includes('--lan');
const https = flags.includes('--https');
if (built && (!lan || https))
    throw Error('Use --built with --lan and terminate HTTPS at the proxy');
const port = localPort();
const extra = (process.env.VIZZY_DEV_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)
    .map((o) => {
        const url = URL.parse(o);
        if (!url || !['http:', 'https:'].includes(url.protocol) || url.href !== url.origin + '/')
            throw Error('VIZZY_DEV_ORIGINS takes addresses such as https://studio.example.org');
        return url;
    });
const addresses = lan
    ? Object.values(networkInterfaces())
          .flat()
          .filter((a) => a && a.family === 'IPv4' && !a.internal)
          .map((a) => a!.address)
    : [];
if (lan && addresses.length === 0)
    throw Error('No network address found. Connect to a network first.');
const names = ['localhost', '127.0.0.1', ...addresses];
// The certificate also covers the listed names, for addresses that reach this machine directly.
const subjectNames = [...new Set([...names, ...extra.map((u) => u.hostname)])];

const directory = resolve('.vizzy-dev/lan');
if (https) {
    // A self-signed certificate for this machine's addresses, kept while they and its validity last.
    const key = directory + '/key.pem';
    const cert = directory + '/cert.pem';
    const subjects = directory + '/names.txt';
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const current = () => {
        if (!existsSync(cert) || !existsSync(subjects)) return false;
        if (readFileSync(subjects, 'utf8') !== subjectNames.join(',')) return false;
        try {
            execFileSync('openssl', ['x509', '-checkend', '86400', '-noout', '-in', cert]);
            return true;
        } catch {
            return false;
        }
    };
    if (!current()) {
        const alt = subjectNames.map((n) => (/^[\d.]+$/.test(n) ? 'IP:' : 'DNS:') + n).join(',');
        execFileSync(
            'openssl',
            [
                'req',
                '-x509',
                '-newkey',
                'ec',
                '-pkeyopt',
                'ec_paramgen_curve:prime256v1',
                '-nodes',
                '-days',
                '365',
                '-subj',
                '/CN=Vizzy development',
                '-addext',
                'subjectAltName=' + alt,
                '-addext',
                'extendedKeyUsage=serverAuth',
                '-keyout',
                key,
                '-out',
                cert
            ],
            { stdio: 'ignore' }
        );
        writeFileSync(subjects, subjectNames.join(','));
    }
}

const scheme = https ? 'https://' : 'http://';
const origins = [...names.map((n) => scheme + n + ':' + port), ...extra.map((u) => u.origin)].join(
    ','
);
// A plain local start keeps the origin dev:setup wrote; other modes and listed origins add theirs.
const env = {
    ...process.env,
    ...(lan && { VIZZY_DEV_LAN: '1' }),
    ...(https && { VIZZY_DEV_TLS: directory, VITE_BASE_URL: 'https://localhost:' + port }),
    ...((lan || https || extra.length > 0) && { ALLOWED_HOSTS: origins, TRUSTED_ORIGINS: origins })
};
if (built) {
    execFileSync('bun', ['run', 'build', '--mode', 'lan-built'], {
        cwd: 'apps/web',
        stdio: 'inherit',
        env: { ...env, NITRO_PRESET: 'bun', NODE_ENV: 'production' }
    });
}
execFileSync('bun', ['run', 'capture:build'], { cwd: 'apps/web', stdio: 'inherit', env });
if (lan)
    console.log(
        (built ? 'Starting built Studio at ' : 'Preparing Studio (wait for LAN ready) at ') +
            [...addresses.map((a) => scheme + a + ':' + port), ...extra.map((u) => u.origin)].join(
                ' '
            ) +
            (https
                ? '\nEach device accepts the self-signed certificate once.'
                : '\nOther devices open Studio only at an https:// address: add :https, or use an HTTPS proxy.') +
            ' Use a trusted network only.'
    );
const host = lan ? '0.0.0.0' : '127.0.0.1';
const args = built
    ? ['--env-file=.env', '.output/lan/server/index.mjs']
    : ['run', 'dev', '--host', host, '--strictPort', ...(lan ? ['--logLevel', 'warn'] : [])];
const studio = spawn('bun', args, {
    cwd: 'apps/web',
    stdio: 'inherit',
    env: built ? { ...env, HOST: host, PORT: String(port), NODE_ENV: 'production' } : env
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => studio.kill(signal));
studio.on('exit', (code) => process.exit(code ?? 1));
