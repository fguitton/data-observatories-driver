import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from 'node:fs';
import { isIPv4, createConnection } from 'node:net';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { MongoClient } from 'mongodb';

import {
    readInstallation,
    installationVersion,
    previousInstallation,
    compatible,
    type Installation
} from '../../../packages/db/src/installation';
import { exchangeChannel, hello, socketPath, readStatus } from '../../../packages/runtime-protocol';

export const home = '/var/lib/vizzy';
export const release = '/usr/share/vizzy/release';
const names = ['vizzy-studio', 'vizzy-image-worker'];
const services = names.map((n) => n + '.service');
const supervisor = 'vizzy-supervisor.service';
export function run(command: string, ...args: string[]) {
    const result = spawnSync(command, args, { stdio: 'inherit' });
    if (result.status !== 0) throw Error(command + ' failed');
}
export const read = (path: string) => readFileSync(path, 'utf8');
export function save(path: string, text: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = path + '.' + randomUUID();
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
}
export function discover(
    links: { ifname: string; addr_info: { scope: string; local: string }[] }[],
    iface?: string
) {
    const choices = links
        .filter((l) => !iface || l.ifname === iface)
        .flatMap((l) =>
            l.addr_info.filter((a) => a.scope === 'global').map((a) => [l.ifname, a.local])
        );
    if (choices.length !== 1)
        throw Error('Choose --interface or --address from ' + JSON.stringify(choices));
    return choices[0][1];
}
export function parse(text: string) {
    const values: Record<string, string> = Object.create(null);
    for (const line of text.split(/\r?\n/)) {
        if (!line || line.startsWith('#')) continue;
        const pair = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
        if (!pair) throw Error('Expected KEY=value');
        values[pair[1]] = pair[2];
    }
    return values;
}
export const required = [
    'SERVER_DATABASE_URL',
    'SERVER_AUTH_SECRET',
    'SERVER_CONFIG_ENCRYPTION_KEY',
    'VIZZY_CLUSTER_SECRET',
    'VITE_BASE_URL'
];
export const storageKeys = [
    'VIZZY_S3_ENDPOINT',
    'VIZZY_S3_BUCKET',
    'VIZZY_S3_ACCESS_KEY',
    'VIZZY_S3_SECRET_KEY'
];
export function checkStorage(env: Record<string, string>) {
    const shared = [...storageKeys, 'VIZZY_S3_REGION'].some((key) => env[key]);
    if (!shared) return;
    for (const key of storageKeys) if (!env[key]?.trim()) throw Error('Missing ' + key);
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.VIZZY_S3_BUCKET))
        throw Error('Invalid VIZZY_S3_BUCKET');
    const key = 'VIZZY_S3_ENDPOINT';
    let url: URL;
    try {
        url = new URL(env[key]);
    } catch {
        throw Error('Invalid ' + key);
    }
    if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.pathname !== '/' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
    )
        throw Error('Invalid ' + key);
}
export function configure(dir: string, address: string, text: string) {
    if (existsSync(dir + '/studio.env')) throw Error('Already configured. Use vizzy activate');
    if (!isIPv4(address)) throw Error('Expected IPv4 address');
    const env = parse(text);
    for (const key of required) if (!env[key]?.trim()) throw Error('Missing ' + key);
    checkStorage(env);
    if (!env.VIZZY_S3_ENDPOINT) env.VIZZY_STORAGE_CONFIG = 'local';
    Object.assign(env, {
        VIZZY_CLUSTER_HOST: address,
        VIZZY_CLUSTER_PORT: '43100',
        VIZZY_CLUSTER_BIND: '0.0.0.0',
        PORT: '3000'
    });
    env.IMAGE_DEEP_ZOOM_NODE_ID ||= address;
    env.VIZZY_NODE_ID ||= address;
    for (const target of ['worker', 'studio']) {
        save(
            dir + '/' + target + '.env',
            Object.entries(env)
                .filter(
                    ([key]) =>
                        target === 'studio' ||
                        /^(IMAGE_|VIZZY_S3_|APP_DATA_|ASSET_DIR$|SERVER_DATABASE_URL$)/.test(key)
                )
                .map(([k, v]) => k + '=' + v + '\n')
                .join('')
        );
    }
}
export function images(text: string) {
    const [version, ...refs] = text.trim().split('\n');
    if (!/^\d+\.\d+\.\d+$/.test(version) || ![2, 3].includes(refs.length))
        throw Error('Invalid release');
    refs.forEach((ref, i) => {
        const name = [...names, 'vizzy-runtime'][i];
        if (
            !/^ghcr\.io\/[a-z0-9._-]+\/vizzy-[a-z-]+@sha256:[a-f0-9]{64}$/.test(ref) ||
            !ref.includes('/' + name + '@')
        )
            throw Error('Invalid image reference');
    });
    return refs;
}
export function units(dir: string, text?: string) {
    const refs = text ? images(text) : [];
    const user = dir + '/.config/systemd/user';
    const wants = user + '/default.target.wants';
    const service = user + '/' + supervisor;
    const containers = dir + '/.config/containers/systemd';
    const address = text ? parse(read(dir + '/studio.env')).VIZZY_CLUSTER_HOST : '';
    if (text && !isIPv4(address)) throw Error('Invalid cluster IP');
    rmSync(wants + '/' + supervisor, { force: true });
    if (refs[2]) {
        mkdirSync(wants, { recursive: true });
        mkdirSync(dir + '/ipc', { recursive: true });
        chmodSync(dir + '/ipc', 0o711);
        save(
            service,
            `[Unit]
Description=Vizzy execution supervisor
Before=vizzy-studio.service

[Service]
ExecStart=/usr/bin/flock -n -F ${dir}/.supervisor.lock /usr/bin/vizzy supervisor ${refs[2]}
KillMode=mixed
Restart=always
RestartSec=3
TimeoutStopSec=25
Delegate=yes
`
        );
        symlinkSync(service, wants + '/' + supervisor);
    } else rmSync(service, { force: true });
    names.forEach((name, i) => {
        const path = containers + '/' + name + '.container';
        if (!text) return rmSync(path, { force: true });
        const ports = i
            ? ''
            : `PublishPort=${address}:3000:3000
PublishPort=${address}:43100:43100`;
        const mount =
            !i && refs[2]
                ? `Volume=${dir}/ipc:/run/vizzy:ro
Environment=VIZZY_SUPERVISOR_SOCKET=${socketPath}`
                : '';
        save(
            path,
            `[Unit]
Description=${name}

[Container]
Image=${refs[i]}
ContainerName=${name}
StopTimeout=60
EnvironmentFile=${dir}/${i ? 'worker' : 'studio'}.env
Volume=vizzy-data:/app/data
${ports}
${mount}

[Service]
Restart=always
RestartSec=5
TimeoutStartSec=180
TimeoutStopSec=90

[Install]
WantedBy=default.target
`
        );
    });
}
export async function probe(path: string, status = false) {
    const socket = createConnection(path);
    const channel = exchangeChannel(socket, socket, () => socket.destroy());
    try {
        const answer = await channel.exchange(
            status ? hello + '/status' : hello,
            status ? 2000 : 18000
        );
        if (status) return readStatus(answer);
        if (answer !== 'ready') throw Error('Guest did not start');
    } finally {
        channel.close();
    }
}
export function serviceNames(dir: string) {
    return existsSync(dir + '/.config/systemd/user/' + supervisor)
        ? [...services, supervisor]
        : services;
}
export const systemctl = (...args: string[]) => run('systemctl', '--user', ...args);
async function stateOf(dir: string) {
    const client = new MongoClient(parse(read(dir + '/studio.env')).SERVER_DATABASE_URL!, {
        serverSelectionTimeoutMS: 5000
    });
    try {
        return await readInstallation(client.db());
    } finally {
        await client.close();
    }
}

export function checkTransition(row: Installation | null, labels: string[], rollback: boolean) {
    if (labels.length !== 2 || labels.some((label) => label !== String(installationVersion)))
        throw Error('Install a compatible Studio and worker image pair before activation.');
    if (rollback && !compatible(row))
        throw Error('Rollback requires a verified compatible installation.');
    if (
        row &&
        ((row.target !== installationVersion && !previousInstallation(row)) ||
            row.version > installationVersion)
    )
        throw Error('Incompatible database. Restore a matching backup before switching binaries.');
}

async function checkImages(dir: string, text: string, rollback: boolean) {
    const labels = images(text)
        .slice(0, 2)
        .map((ref) => {
            const result = spawnSync(
                'podman',
                [
                    'image',
                    'inspect',
                    '--format',
                    '{{ index .Labels "io.vizzy.installation-version" }}',
                    ref
                ],
                { encoding: 'utf8' }
            );
            if (result.status !== 0) throw Error('Cannot verify image compatibility.');
            return result.stdout.trim();
        });
    checkTransition(await stateOf(dir), labels, rollback);
}

function stopFailed(dir: string) {
    systemctl('stop', ...serviceNames(dir));
    units(dir);
    systemctl('daemon-reload');
}
export async function install(dir: string, text?: string) {
    if (!text || !images(text)[2]) {
        if (existsSync(dir + '/.config/systemd/user/' + supervisor)) systemctl('stop', supervisor);
    }
    units(dir, text);
    systemctl('daemon-reload');
    if (!text) return;
    const runtime = images(text)[2];
    if (runtime) systemctl('restart', supervisor);
    systemctl('restart', ...services);
    const address = parse(read(dir + '/studio.env')).VIZZY_CLUSTER_HOST;
    let deadline = Date.now() + 120000;
    let error: unknown;
    while (Date.now() < deadline) {
        try {
            for (const port of [3000, 43100]) {
                const response = await fetch(
                    'http://' + address + ':' + port + (port === 3000 ? '/api/ready' : '/'),
                    {
                        redirect: 'manual',
                        signal: AbortSignal.timeout(2000)
                    }
                );
                await response.body?.cancel();
                if (port === 3000 && response.status !== 200)
                    throw Error('Studio readiness returned ' + response.status);
            }
            run(
                'podman',
                'exec',
                '--user',
                'app',
                names[1],
                'node',
                '/app/image-worker/queue.mjs',
                '--healthcheck'
            );
            if (runtime) await probe(dir + '/ipc/agent.sock');
            return;
        } catch (e) {
            error = e;
            if (Date.now() + 10000 >= deadline) {
                const row = await stateOf(dir);
                if (row?.owner && row.until && row.until.getTime() > Date.now())
                    deadline = Date.now() + 120000;
            }
            await delay(2000);
        }
    }
    throw Error('Readiness failed: ' + String(error));
}
export async function activate(
    dir: string,
    text: string,
    apply = install,
    ensure = (ref: string) => {
        if (spawnSync('podman', ['image', 'exists', ref]).status !== 0) run('podman', 'pull', ref);
    },
    check = checkImages,
    stop = stopFailed,
    rollback = false
) {
    const active = dir + '/active';
    const old = existsSync(active) ? read(active) : undefined;
    for (const ref of images(text)) ensure(ref);
    await check(dir, text, rollback);
    try {
        await apply(dir, text);
        if (old && old !== text) save(dir + '/previous', old);
        save(active, text);
    } catch (e) {
        // Stop the failed writer before checking whether the previous binary is safe.
        const cleanup = (errors: unknown[]) => {
            try {
                stop(dir);
            } catch (cause) {
                throw new AggregateError(
                    [...errors, cause],
                    'Activation cleanup failed. Verify all services are stopped before retrying.'
                );
            }
        };
        cleanup([e]);
        if (old && old !== text) {
            try {
                await check(dir, old, true);
            } catch (cause) {
                throw new AggregateError(
                    [e, cause],
                    'Activation failed. Services stopped. Resume the upgrade or restore matching data before rollback.'
                );
            }
            try {
                await apply(dir, old);
            } catch (cause) {
                cleanup([e, cause]);
                throw new AggregateError(
                    [e, cause],
                    'Activation and rollback failed. Services stopped. Inspect the service logs before retrying.'
                );
            }
        }
        throw e;
    }
}
