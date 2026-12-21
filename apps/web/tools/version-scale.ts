import assert from 'node:assert/strict';
/** Bounded, offline comparison of Git storage changes. Uses real Git and an in-memory object store. */
function fixture(i: number) {
    let state = i + 1;
    const bytes = Buffer.alloc(8192);
    for (let n = 0; n < bytes.length; n++) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        bytes[n] = state & 255;
    }
    return bytes.toString('hex');
}

import { commitFiles, gitHttp, history, mergeSource } from '../src/server/workspace/git';
import { digest, type Head, type Repository } from '../src/server/workspace/store';

const objects = new Map<string, Buffer>();
const refs: Array<Head & { key: string; name: string }> = [];
const put = async (data: Uint8Array) => {
    assert(data.length <= 10000000);
    const hash = digest(data);
    objects.set(hash, Buffer.from(data));
    return hash;
};
let reads = 0;
const repo = {
    id: 'a'.repeat(24),
    put,
    read: async (hash: string) => {
        reads++;
        return objects.get(hash)!;
    },
    entry: async (path: string, text: string) => ({
        path,
        hash: await put(Buffer.from(text)),
        size: Buffer.byteLength(text)
    }),
    refs: async () => refs,
    save: async (base: Head, patch: Partial<Head>) => ({
        ...base,
        ...patch,
        version: base.version + 1
    })
} as unknown as Repository;
let main: Head = { _id: repo.id, version: 0, commit: '', pack: '', dirty: false, files: [] };
async function change(head: Head, i: number) {
    const data = Buffer.from('//' + fixture(i) + '\n');
    const entry = { path: 'src/file' + (i % 4) + '.ts', size: data.length, hash: await put(data) };
    const files = [...head.files.filter((f) => f.path !== entry.path), entry];
    return commitFiles(repo, { ...head, files, dirty: true }, 'Save ' + i);
}
const packet = (line: string) => (line.length + 4).toString(16).padStart(4, '0') + line;
async function transfer(have?: string) {
    const wants = [main, ...refs].map((head) => packet('want ' + head.commit + '\n')).join('');
    const body = wants + '0000' + (have ? packet('have ' + have + '\n') : '') + packet('done\n');
    const response = await gitHttp(
        repo,
        main,
        new Request('http://localhost/git-upload-pack', { method: 'POST', body }),
        'git-upload-pack'
    );
    const pack = Buffer.from(await response.arrayBuffer());
    assert(pack.includes(Buffer.from('PACK')));
    return pack.length;
}
const sizes = () => [...objects.values()].reduce((n, b) => n + b.length, 0);
const measure = async (name: string, fn: () => Promise<unknown>) => {
    const start = performance.now();
    reads = 0;
    const value = await fn();
    console.log({
        name,
        ms: Math.round(performance.now() - start),
        reads,
        bytes: sizes(),
        result: value
    });
};
let previous = '';
await measure('commit 100', async () => {
    for (let i = 0; i < 100; i++) {
        previous = main.commit;
        main = await change(main, i);
    }
    return main.version;
});
await measure('branch 30', async () => {
    for (let i = 0; i < 30; i++)
        refs.push({ ...(await change(main, 100 + i)), key: 'b' + i, name: 'b' + i });
    return refs.length;
});
await measure('clone', () => transfer());
await measure('fetch', () => transfer(previous));
await measure('merge', async () => (await mergeSource(repo, refs[0]!, refs[1]!, 'Combine')).kind);
await measure('history', async () => (await history(repo, main)).length);
