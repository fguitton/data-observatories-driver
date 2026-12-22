// Start Studio on every network interface over HTTPS, so that phones, tablets and other computers
// on a trusted network can join as walls and controllers. Browsers create device keys only in a
// secure context, and sign-in must not cross the network in clear.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';

import { localPort } from './port';

if (process.argv.length > 2) throw Error('Use bun run dev:lan');
const port = localPort();
const addresses = Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => a!.address);
if (addresses.length === 0) throw Error('No network address found. Connect to a network first.');
const names = ['localhost', '127.0.0.1', ...addresses];

const directory = resolve('.vizzy-dev/lan');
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

const origins = names.map((n) => 'https://' + n + ':' + port).join(',');
const env = {
    ...process.env,
    VIZZY_DEV_LAN: '1',
    VIZZY_DEV_TLS: directory,
    VITE_BASE_URL: 'https://localhost:' + port,
    ALLOWED_HOSTS: origins,
    TRUSTED_ORIGINS: origins
};
execFileSync('bun', ['run', 'capture:build'], { cwd: 'apps/web', stdio: 'inherit', env });
console.log(
    'Studio on this network: ' +
        addresses.map((a) => 'https://' + a + ':' + port).join(' ') +
        '\nEach device accepts the self-signed certificate once. Use a trusted network only.'
);
const studio = spawn('bun', ['run', 'dev', '--host', '0.0.0.0', '--strictPort'], {
    cwd: 'apps/web',
    stdio: 'inherit',
    env
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => studio.kill(signal));
studio.on('exit', (code) => process.exit(code ?? 1));
