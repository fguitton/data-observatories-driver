import { existsSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/** Find a command on PATH, as the shell would. */
function which(name: string) {
    const suffixes =
        process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
    for (const dir of (process.env.PATH ?? '').split(delimiter))
        for (const suffix of suffixes) {
            const file = join(dir, name + suffix);
            if (dir && existsSync(file) && statSync(file).isFile()) return file;
        }
}

/** The container CLI for local development: Docker, or Podman where Docker is absent. */
export function containerEngine() {
    const found = which('docker') ?? which('podman');
    if (!found) throw Error('Install Docker or Podman, with Compose, to run the local stack');
    return found;
}
