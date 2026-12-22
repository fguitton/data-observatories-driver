// Start Studio for local development at the port bun run dev:port chose. --lan listens on every
// interface so that phones, tablets and other computers on a trusted network can reach it.
// --https serves a self-signed certificate: browsers create device keys only in a secure context,
// so walls and controllers on other devices pair over HTTPS only.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';

import { localPort } from './port';

const flags = process.argv.slice(2);
if (flags.some((f) => f !== '--lan' && f !== '--https')) throw Error('Expected --lan or --https');
const lan = flags.includes('--lan');
const https = flags.includes('--https');
const port = localPort();
const addresses = lan
    ? Object.values(networkInterfaces())
          .flat()
          .filter((a) => a && a.family === 'IPv4' && !a.internal)
          .map((a) => a!.address)
    : [];
if (lan && addresses.length === 0)
    throw Error('No network address found. Connect to a network first.');
const names = ['localhost', '127.0.0.1', ...addresses];

const directory = resolve('.vizzy-dev/lan');
if (https) {
    // A self-signed certificate for this machine's addresses, kept while they and its validity last.
    const key = directory + '/key.pem';
    const cert = directory + '/cert.pem';
    const subjects = directory + '/names.txt';
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const current = () => {
        if (!existsSync(cert) || !existsSync(subjects)) return false;
        if (readFileSync(subjects, 'utf8') !== names.join(',')) return false;
        try {
            execFileSync('openssl', ['x509', '-checkend', '86400', '-noout', '-in', cert]);
            return true;
        } catch {
            return false;
        }
    };
    if (!current()) {
        const alt = names.map((n) => (/^[\d.]+$/.test(n) ? 'IP:' : 'DNS:') + n).join(',');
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
        writeFileSync(subjects, names.join(','));
    }
}

const scheme = https ? 'https://' : 'http://';
const origins = names.map((n) => scheme + n + ':' + port).join(',');
// A plain local start keeps the origin dev:setup wrote; other modes add theirs.
const env = {
    ...process.env,
    ...(lan && { VIZZY_DEV_LAN: '1' }),
    ...(https && { VIZZY_DEV_TLS: directory, VITE_BASE_URL: 'https://localhost:' + port }),
    ...((lan || https) && { ALLOWED_HOSTS: origins, TRUSTED_ORIGINS: origins })
};
execFileSync('bun', ['run', 'capture:build'], { cwd: 'apps/web', stdio: 'inherit', env });
if (lan)
    console.log(
        'Studio on this network: ' +
            addresses.map((a) => scheme + a + ':' + port).join(' ') +
            (https
                ? '\nEach device accepts the self-signed certificate once.'
                : '\nWalls and controllers on other devices pair only over HTTPS: add :https.') +
            ' Use a trusted network only.'
    );
const host = lan ? '0.0.0.0' : '127.0.0.1';
const studio = spawn('bun', ['run', 'dev', '--host', host, '--strictPort'], {
    cwd: 'apps/web',
    stdio: 'inherit',
    env
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => studio.kill(signal));
studio.on('exit', (code) => process.exit(code ?? 1));
