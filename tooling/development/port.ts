// Studio's local port lives in one place: the origin dev:setup writes to .vizzy-dev/bootstrap.env,
// copied into apps/web/.env. Everything else reads it from there. bun run dev:port N moves it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { parse } from '../../apps/agent/src/deployment';
import { defaultPort, portOf } from './catalog';

const seed = '.vizzy-dev/bootstrap.env';
const file = 'apps/web/.env';
const keys = ['VITE_BASE_URL', 'ALLOWED_HOSTS', 'TRUSTED_ORIGINS'];

/** Studio's port in this checkout, or the default before dev:setup has run. */
export function localPort() {
    return existsSync(seed) ? portOf(parse(readFileSync(seed, 'utf8')).VITE_BASE_URL) : defaultPort;
}

if (import.meta.main) {
    const next = Number(process.argv[2]);
    if (process.argv.length !== 3 || !Number.isInteger(next) || next < 1024 || next > 65535)
        throw Error('Use bun run dev:port N, with N from 1024 to 65535');
    if (!existsSync(seed)) throw Error('Run bun run dev:setup first');
    const current = localPort();
    if (
        await fetch('http://127.0.0.1:' + current + '/', { signal: AbortSignal.timeout(2000) })
            .then(() => true)
            .catch((e) => e.name === 'TimeoutError')
    )
        throw Error('Stop Studio before moving it to another port');
    const origin = 'http://localhost:' + next;
    for (const path of [seed, file].filter(existsSync)) {
        const lines = readFileSync(path, 'utf8').split('\n');
        for (const key of keys) {
            const at = lines.findIndex((line) => line.startsWith(key + '='));
            if (at < 0) throw Error('Missing ' + key + ' in ' + path);
            lines[at] = key + '=' + origin;
        }
        writeFileSync(path, lines.join('\n'));
    }
    console.log('Studio will listen on ' + origin + ' from its next start.');
}
