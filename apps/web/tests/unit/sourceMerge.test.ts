import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';

import { assemble, conflictParts } from '../../src/lib/mergeReview';
import {
    commitFiles,
    divergence,
    mergeSource,
    gitHttp,
    history
} from '../../src/server/workspace/git';
import { decodePackIndex, readPackParts } from '../../src/server/workspace/packIndex';
import { digest, type Head, type Repository } from '../../src/server/workspace/store';
// The repository's objects live in memory; Git itself runs as it does on the server.
function repository() {
    const objects = new Map<string, Buffer>();
    const put = async (data: Uint8Array) => {
        if (data.length > 10000000) throw Error('Object limit');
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

// Each merge starts multiple Git processes. Windows process startup alone can exceed five seconds.
const gitTimeout = process.platform === 'win32' ? 60_000 : undefined;

test(
    'a branch whose base is main’s tip moves main to the branch’s code',
    async () => {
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
    },
    gitTimeout
);

test(
    'independent changes on main and the branch merge into a commit with both parents',
    async () => {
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
    },
    gitTimeout
);

test(
    'the same line changed on both sides is a conflict, and nothing is merged',
    async () => {
        const repo = repository();
        const base = await save(repo, empty, { 'src/a.ts': lines('a', 'b') }, 'Start');
        const main = await save(repo, base, { 'src/a.ts': lines('main', 'b') }, 'Main');
        const branch = await save(repo, base, { 'src/a.ts': lines('branch', 'b') }, 'Branch');
        expect(await mergeSource(repo, main, branch, 'Merge')).toMatchObject({
            kind: 'conflict',
            paths: ['src/a.ts']
        });
    },
    gitTimeout
);

test(
    'unsaved code on either side is refused before anything merges',
    async () => {
        const repo = repository();
        const base = await save(repo, empty, { 'src/a.ts': 'a\n' }, 'Start');
        const refused = await mergeSource(repo, { ...base, dirty: true }, base, 'Merge').then(
            () => '',
            (e: Error) => e.message
        );
        expect(refused).toBe('Save the code as a version first.');
    },
    gitTimeout
);

test(
    'separate Git hunks can be combined, edited and saved without accepting markers (VER-23)',
    async () => {
        const repo = repository();
        const path = 'src/a.ts';
        const source = (a: string, b: string) =>
            lines(a, 'one', 'two', 'three', 'four', 'five', 'six', 'seven', b);
        const base = await save(repo, empty, { [path]: source('a', 'b') }, 'Start');
        const main = await save(repo, base, { [path]: source('left', 'L') }, 'Main');
        const branch = await save(repo, base, { [path]: source('right', 'R') }, 'Branch');
        const conflict = await mergeSource(repo, main, branch, 'Merge');
        if (conflict.kind !== 'conflict') throw Error('Expected a conflict');
        const file = conflict.files.get(path)!;
        expect(file.base).toBe(source('a', 'b'));
        expect(file.main).toBe(source('left', 'L'));
        expect(file.branch).toBe(source('right', 'R'));
        const parts = conflictParts(file.combined);
        expect(assemble(parts, {})).toBeUndefined();
        expect(assemble(parts, { 0: 'main', 2: 'branch' })).toBe(source('left', 'R'));
        await expect(
            mergeSource(repo, main, branch, 'Merge', {}, undefined, { [path]: file.combined })
        ).rejects.toThrow('markers');
        const merged = await mergeSource(repo, main, branch, 'Merge', {}, undefined, {
            [path]: source('edited', 'R')
        });
        if (merged.kind !== 'merge') throw Error('Expected a merge');
        expect(await text(repo, merged, path)).toBe(source('edited', 'R'));
    },
    gitTimeout
);

test('Git history larger than one object survives clone, merge and native pack restoration', async () => {
    const repo = repository();
    Object.assign(repo, { refs: async () => [] });
    const saveLarge = (head: Head, i: number) =>
        save(
            repo,
            head,
            { 'assets/data.txt': randomBytes(4200000).toString('base64') },
            'Revision ' + i
        );
    const first = await saveLarge(empty, 1);
    expect(decodePackIndex(await repo.read(first.pack))).toBeNull();
    const second = await saveLarge(first, 2);
    const third = await saveLarge(second, 3);
    const parts = await readPackParts(repo, third.pack);
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe(first.pack);
    const want = 'want ' + third.commit + '\n';
    const body = (want.length + 4).toString(16).padStart(4, '0') + want + '00000009done\n';
    const response = await gitHttp(
        repo,
        third,
        new Request('http://localhost/git-upload-pack', { method: 'POST', body }),
        'git-upload-pack'
    );
    const data = Buffer.from(await response.arrayBuffer());
    expect(data.length).toBeGreaterThan(12000000);
    expect(data.subarray(0, 12).toString()).toBe('0008NAK\nPACK');
    expect(await history(repo, third)).toHaveLength(3);
    expect(await mergeSource(repo, first, third, 'Bring forward')).toMatchObject({
        kind: 'fast-forward',
        pack: third.pack
    });
    const read = repo.read;
    Object.assign(repo, {
        read: (key: string) => {
            if (key === parts[0]) throw Error('Lost oldest part');
            return read(key);
        }
    });
    await expect(history(repo, third)).rejects.toThrow('Lost oldest part');
}, 90000);
test('future and malformed indexes are rejected', () => {
    for (const s of [
        { schema: 2, segments: [] },
        { schema: 1, segments: [{ tip: 'a'.repeat(40), parts: ['../invalid'], depth: 1, size: 1 }] }
    ])
        expect(() => decodePackIndex(Buffer.from(JSON.stringify(s)))).toThrow();
});
