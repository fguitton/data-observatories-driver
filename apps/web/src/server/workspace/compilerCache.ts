import type { FileEntry } from './store';

// Scope to the gateway's loaded compiler and SDK. Only verified source objects
// contribute to this key. Release metadata and media are assembled afterwards.
export function compilerInput(
    project: string,
    branch: string | undefined,
    files: FileEntry[],
    settings: unknown
) {
    return JSON.stringify([project, branch, files.map(({ path, hash }) => [path, hash]), settings]);
}

/** Share only successful compilation, never authorisation, storage reads or runtime state. */
export function compilerCache<T>(budget = 16 * 1024 * 1024, ttl = 60_000) {
    const pending = new Map<string, Promise<T>>();
    const results = new Map<string, { data: Buffer; until: number }>();
    let size = 0;
    function remove(key: string) {
        const item = results.get(key);
        if (item) size -= item.data.length;
        results.delete(key);
    }
    return async (key: string, build: () => Promise<T>) => {
        const cached = results.get(key);
        if (cached && cached.until > Date.now()) {
            results.delete(key);
            results.set(key, cached);
            return JSON.parse(cached.data.toString()) as T;
        }
        if (cached) remove(key);
        const active = pending.get(key);
        if (active) return structuredClone(await active);
        const job = build();
        pending.set(key, job);
        try {
            const result = await job;
            const data = Buffer.from(JSON.stringify(result));
            if (data.length <= budget) {
                while (results.size >= 32 || size + data.length > budget)
                    remove(results.keys().next().value!);
                size += data.length;
                results.set(key, { data, until: Date.now() + ttl });
            }
            return result;
        } finally {
            pending.delete(key);
        }
    };
}
