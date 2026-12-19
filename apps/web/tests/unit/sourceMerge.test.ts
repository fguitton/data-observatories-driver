import { expect, test } from 'bun:test';

import { commitFiles, divergence, mergeSource } from '../../src/server/workspace/git';
import { digest, type Head, type Repository } from '../../src/server/workspace/store';

// The repository's objects live in memory; Git itself runs as it does on the server.
function repository() {
    const objects = new Map<string, Buffer>();
    const put = async (data: Uint8Array) => {
        const hash = digest(data);
        objects.set(hash, Buffer.from(data));
        return hash;
    };
    return {
        id: 'a'.repeat(24),
        put,
        read: async (hash: string) => objects.get(hash)!,
        entry: async (path: string, text: string) => ({
            path,
            hash: await put(Buffer.from(text)),
            size: Buffer.byteLength(text)
        }),
        save: async (base: Head, patch: Partial<Head>) => ({
            ...base,
            ...patch,
            version: base.version + 1
        })
    } as unknown as Repository;
}
const empty: Head = { _id: 'main', version: 0, commit: '', pack: '', files: [], dirty: false };
async function save(repo: Repository, base: Head, files: Record<string, string>, message: string) {
    const entries = await Promise.all(
        Object.entries(files).map(([path, text]) => repo.entry(path, text))
    );
    return commitFiles(repo, { ...base, files: entries, dirty: true }, message);
}
async function text(repo: Repository, head: { files: Head['files'] }, path: string) {
    return (await repo.read(head.files.find((f) => f.path === path)!.hash)).toString();
}
const lines = (...rows: string[]) => rows.join('\n') + '\n';

test('a branch whose base is main’s tip moves main to the branch’s code', async () => {
    const repo = repository();
    const base = await save(repo, empty, { 'src/a.ts': lines('a', 'b') }, 'Start');
    const branch = await save(repo, base, { 'src/a.ts': lines('a', 'B') }, 'Change b');

    const merged = await mergeSource(repo, base, branch, 'Merge');
    expect(merged).toMatchObject({ kind: 'fast-forward', commit: branch.commit });
    expect(await divergence(repo, base, [{ key: 'b', head: branch }])).toEqual(
        new Map([['b', { ahead: 1, behind: 0 }]])
    );
    // Once main holds it, there is nothing left to merge.
    expect(await mergeSource(repo, branch, base, 'Merge')).toEqual({ kind: 'in-main' });
});

test('independent changes on main and the branch merge into a commit with both parents', async () => {
    const repo = repository();
    const base = await save(
        repo,
        empty,
        { 'src/a.ts': lines('a', 'b', 'c', 'd', 'e'), 'src/b.ts': 'one\n' },
        'Start'
    );
    const main = await save(
        repo,
        base,
        { 'src/a.ts': lines('A', 'b', 'c', 'd', 'e'), 'src/b.ts': 'one\n' },
        'Main edits a'
    );
    const branch = await save(
        repo,
        base,
        { 'src/a.ts': lines('a', 'b', 'c', 'd', 'E'), 'src/c.ts': 'new\n' },
        'Branch edits e, adds c, removes b'
    );
    expect(await divergence(repo, main, [{ key: 'b', head: branch }])).toEqual(
        new Map([['b', { ahead: 1, behind: 1 }]])
    );

    const merged = await mergeSource(repo, main, branch, 'Merge the branch into main');
    if (merged.kind !== 'merge') throw Error('Expected a merge, got ' + merged.kind);
    expect(await text(repo, merged, 'src/a.ts')).toBe(lines('A', 'b', 'c', 'd', 'E'));
    expect(merged.files.map((f) => f.path)).toEqual(['src/a.ts', 'src/c.ts']);
    // The merge commit has main and the branch as parents: both are now behind it by nothing.
    const after = { ...main, commit: merged.commit, pack: merged.pack, files: merged.files };
    expect(await divergence(repo, after, [{ key: 'b', head: branch }])).toEqual(
        new Map([['b', { ahead: 0, behind: 2 }]])
    );
});

test('the same line changed on both sides is a conflict, and nothing is merged', async () => {
    const repo = repository();
    const base = await save(repo, empty, { 'src/a.ts': lines('a', 'b') }, 'Start');
    const main = await save(repo, base, { 'src/a.ts': lines('main', 'b') }, 'Main');
    const branch = await save(repo, base, { 'src/a.ts': lines('branch', 'b') }, 'Branch');
    expect(await mergeSource(repo, main, branch, 'Merge')).toEqual({
        kind: 'conflict',
        paths: ['src/a.ts']
    });
});

test('unsaved code on either side is refused before anything merges', async () => {
    const repo = repository();
    const base = await save(repo, empty, { 'src/a.ts': 'a\n' }, 'Start');
    const refused = await mergeSource(repo, { ...base, dirty: true }, base, 'Merge').then(
        () => '',
        (e: Error) => e.message
    );
    expect(refused).toBe('Save the code as a version first.');
});
