import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';

import type { ClientSession } from 'mongodb';

import { attachPacks, packs } from './packIndex';
import {
    digest,
    editorLimit,
    checkPath,
    validateTree,
    WorkspaceError,
    type Head,
    type InitialCommit,
    type PushedSlides,
    type Repository
} from './store';

const branchName = (repo: Repository, base: Head) =>
    base.refName ?? (repo.branch ? 'legacy-' + repo.branch : 'main');
const ref = (repo: Repository, base: Head) => 'refs/heads/' + branchName(repo, base);
export type StudioAuthor = { id: string; name?: string | null; versionId?: string };
export function gitIdentity(author?: StudioAuthor) {
    if (!author) return { name: 'Vizzy', email: 'studio@vizzy.invalid' };
    const code = digest('vizzy-git/' + author.id.trim().toLowerCase()).slice(0, 20);
    const name = author.name
        ?.replace(/[<>\p{C}]/gu, '')
        .trim()
        .slice(0, 96);
    return {
        name: name && !name.includes('@') ? name : 'Vizzy contributor ' + code.slice(0, 7),
        email: code + '@users.noreply.vizzy.invalid'
    };
}
const withTrailer = (message: string, author?: StudioAuthor) =>
    message + '\n' + (author?.versionId ? '\nVizzy-Version: ' + author.versionId + '\n' : '');
type Git = (
    args: string[],
    input?: string | Uint8Array,
    exits?: number[],
    author?: StudioAuthor
) => Promise<Buffer>;
let active = 0;
async function withRepo<T>(
    repo: Repository,
    base: Head,
    work: (git: Git, upload: (body: Uint8Array, signal: AbortSignal) => Response) => Promise<T>
) {
    if (active >= 6) throw new WorkspaceError('Git is busy', 503);
    active++;
    let dir: string | undefined;
    let streaming = false;
    async function cleanup() {
        active--;
        if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
    try {
        dir = await mkdtemp(join(tmpdir(), 'vizzy-git-'));
        const run = (args: string[], author?: StudioAuthor) =>
            spawn(
                'git',
                [
                    '-c',
                    'receive.fsckObjects=true',
                    '-c',
                    'receive.maxInputSize=10000000',
                    '-c',
                    'gc.auto=0',
                    '-c',
                    'receive.autogc=false',
                    '-c',
                    'pack.threads=1',
                    ...args
                ],
                {
                    cwd: dir,
                    windowsHide: true,
                    timeout: 30000,
                    env: {
                        PATH: process.env.PATH,
                        SystemRoot: process.env.SystemRoot,
                        HOME: dir,
                        GIT_CONFIG_NOSYSTEM: '1',
                        GIT_TERMINAL_PROMPT: '0',
                        GIT_AUTHOR_NAME: gitIdentity(author).name,
                        GIT_COMMITTER_NAME: 'Vizzy',
                        GIT_AUTHOR_EMAIL: gitIdentity(author).email,
                        GIT_COMMITTER_EMAIL: 'studio@vizzy.invalid'
                    }
                }
            );
        const upload = (input: Uint8Array, signal: AbortSignal) => {
            const child = run(['upload-pack', '--stateless-rpc', '.']);
            const stop = () => {
                if (child.exitCode === null) child.kill();
            };
            const done = new Promise<boolean>((resolve) => {
                child.on('error', () => resolve(false));
                child.on('close', (code) => resolve(code === 0));
            });
            // The repository belongs to this process until stdout has finished or the client disconnects.
            streaming = true;
            signal.addEventListener('abort', stop, { once: true });
            void done
                .then(async () => {
                    signal.removeEventListener('abort', stop);
                    await cleanup();
                })
                .catch((error) => console.warn('Git upload cleanup failed', error));
            child.stderr.resume();
            child.stdin.on('error', () => {});
            child.stdin.end(input);
            if (signal.aborted) stop();
            const iterator = child.stdout[Symbol.asyncIterator]();
            const stream = new ReadableStream<Uint8Array>({
                async pull(controller) {
                    try {
                        const next = await iterator.next();
                        if (!next.done) controller.enqueue(next.value as Uint8Array);
                        else if (await done) controller.close();
                        else controller.error(Error('Git upload did not complete'));
                    } catch (error) {
                        stop();
                        controller.error(error);
                    }
                },
                cancel() {
                    stop();
                    child.stdout.destroy();
                }
            });
            return new Response(stream, {
                headers: {
                    'content-type': 'application/x-git-upload-pack-result',
                    'cache-control': 'no-store'
                }
            });
        };
        const git: Git = (args, input = '', exits = [0], author) =>
            new Promise((resolve, reject) => {
                const child = run(args, author);
                const out: Buffer[] = [];
                let bytes = 0;
                child.on('error', reject);
                child.stderr.resume();
                child.stdin.on('error', () => {});
                child.stdout.on('data', (chunk: Buffer) => {
                    bytes += chunk.length;
                    if (bytes > 12000000) child.kill();
                    else out.push(chunk);
                });
                child.on('close', (code) =>
                    exits.includes(code ?? -1) && bytes <= 12000000
                        ? resolve(Buffer.concat(out))
                        : reject(
                              new WorkspaceError(
                                  'Git operation failed or exceeded limit: ' + args[0],
                                  422
                              )
                          )
                );
                child.stdin.end(input);
            });
        await git([
            'init',
            '--quiet',
            '--bare',
            '--initial-branch=' + branchName(repo, base),
            '--object-format=sha1'
        ]);
        attachPacks(git, repo, dir);
        if (base.commit) {
            await packs(git).load(base);
            await git(['update-ref', ref(repo, base), base.commit]);
        }
        return await work(git, upload);
    } finally {
        if (!streaming) await cleanup();
    }
}

/** Files renamed from `base` to `commit`, so a review of a moved file can follow it. */
async function renames(git: Git, base: Head, commit: string, files: Head['files']) {
    const previous = new Set(base.files.map((file) => file.path));
    const moves: NonNullable<Head['moves']> = [];
    // Valid workspace paths exclude tabs, newlines and Git quoting characters.
    const changes = await git([
        'diff-tree',
        '--no-commit-id',
        '-r',
        '--name-status',
        '--diff-filter=R',
        '-M60%',
        '-l200',
        base.commit,
        commit
    ]);
    for (const line of changes.toString().trimEnd().split('\n')) {
        const [kind, from, to] = line.split('\t');
        if (kind.startsWith('R') && previous.has(from) && files.some((f) => f.path === to))
            moves.push({ from, to });
    }
    return moves;
}

async function advance(
    repo: Repository,
    base: Head,
    git: Git,
    commit: string,
    files: Head['files'],
    initialize?: InitialCommit
) {
    const pack = await packs(git).save(commit, base);
    return repo.save(base, { commit, pack, dirty: false, files: revised(base, files) }, initialize);
}
/** A file keeps its revision while its content is unchanged, so open editors keep their copy. */
function revised(base: Head, files: Head['files']) {
    const previous = new Map(base.files.map((file) => [file.path, file]));
    return files.map(({ path, hash, size, identity }) => ({
        path,
        hash,
        size,
        revision:
            previous.get(path)?.hash === hash ? previous.get(path)?.revision : crypto.randomUUID(),
        ...(identity ? { identity } : {})
    }));
}
/** Writes the shared draft as a Git tree and commit on top of the head's commit. */
async function writeCommit(
    repo: Repository,
    base: Head,
    git: Git,
    message: string,
    author?: StudioAuthor
) {
    const index = [];
    for (const f of base.files) {
        const oid = (await git(['hash-object', '-w', '--stdin'], await repo.read(f.hash)))
            .toString()
            .trim();
        index.push('100644 ' + oid + '\t' + checkPath(f.path) + '\0');
    }
    await git(['update-index', '-z', '--index-info'], index.join(''));
    const tree = (await git(['write-tree'])).toString().trim();
    return (
        await git(
            ['commit-tree', tree, ...(base.commit ? ['-p', base.commit] : [])],
            withTrailer(message, author),
            [0],
            author
        )
    )
        .toString()
        .trim();
}
function checkMessage(base: Head, message: string) {
    if (!base.dirty || !message.trim() || message.length > 500)
        throw new WorkspaceError('Provide changes and a commit message');
}
export function commitFiles(
    repo: Repository,
    base: Head,
    message: string,
    initialize?: InitialCommit,
    author?: StudioAuthor
) {
    checkMessage(base, message);
    return withRepo(repo, base, async (git) =>
        advance(
            repo,
            base,
            git,
            await writeCommit(repo, base, git, message, author),
            base.files,
            initialize
        )
    );
}
/**
 * The shared draft as a Git commit, written to storage but not yet on the branch (VER-08): the
 * caller moves the head with `repo.stage` in its own transaction, so a version and its commit
 * land together. Objects written for a transaction that then fails are unreferenced and harmless.
 */
export function prepareCommit(
    repo: Repository,
    base: Head,
    message: string,
    author?: StudioAuthor
) {
    checkMessage(base, message);
    return withRepo(repo, base, async (git) => {
        const commit = await writeCommit(repo, base, git, message, author);
        const pack = await packs(git).save(commit, base);
        return { commit, pack, dirty: false, files: revised(base, base.files) };
    });
}
export function history(repo: Repository, base: Head) {
    if (!base.commit) return Promise.resolve([]);
    return withRepo(repo, base, async (git) =>
        (await git(['log', '-50', '--format=%H %s', ref(repo, base)])).toString().trim().split('\n')
    );
}
async function treeBlobs(git: Git, commit: string, inspectLegacy = false) {
    const lines = (await git(['ls-tree', '-rz', '-l', commit]))
        .toString()
        .split('\0')
        .filter(Boolean);
    const blobs = lines.map((line) => {
        const m = /^100644 blob ([a-f0-9]{40}) +(\d+)\t(.+)$/.exec(line);
        if (!m) throw new WorkspaceError('Only ordinary source files are supported');
        return { path: checkPath(m[3]), hash: m[1], size: Number(m[2]) };
    });
    if (!inspectLegacy && blobs.some((b) => b.path.toLowerCase() === 'vizzy.json'))
        throw new WorkspaceError('Remove vizzy.json and configure schedules in Studio', 422);
    validateTree(blobs);
    return blobs;
}
export async function pinnedFiles(
    repo: Repository,
    pin: { source: string; pack?: string },
    path: string | null
) {
    if (!pin.pack || !/^[a-f0-9]{40}$/.test(pin.source))
        throw new WorkspaceError('This release has no archived Git pack', 404);
    return withRepo(
        repo,
        { ...(await repo.head()), commit: pin.source, pack: pin.pack },
        async (git) => {
            const blobs = await treeBlobs(git, pin.source);
            const file = blobs.find((f) => f.path === path);
            if (path !== null && !file) throw new WorkspaceError('Missing source file', 404);
            if (file && file.size > editorLimit)
                throw new WorkspaceError('File exceeds the preview limit', 413);
            return {
                source: pin.source,
                files: blobs.map((f) => ({
                    path: f.path,
                    size: f.size,
                    preview: f.size <= editorLimit
                })),
                text: file ? (await git(['cat-file', 'blob', file.hash])).toString() : null
            };
        }
    );
}
async function importTree(repo: Repository, git: Git, commit: string) {
    const blobs = await treeBlobs(git, commit);
    const files = [];
    for (const blob of blobs) {
        const data = await git(['cat-file', 'blob', blob.hash]);
        if (!Buffer.from(data.toString()).equals(data)) throw new WorkspaceError('Expected UTF-8');
        files.push(await repo.entry(blob.path, data.toString()));
    }
    return files;
}
export async function limitedBody(request: Request, max = 1500000) {
    if (Number(request.headers.get('content-length')) > max)
        throw new WorkspaceError('Request too large', 413);
    const reader = request.body?.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    if (reader)
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if ((size += value.length) > max) {
                await reader.cancel();
                throw new WorkspaceError('Request too large', 413);
            }
            parts.push(value);
        }
    return Buffer.concat(parts);
}
const zero = '0'.repeat(40);
export function validateBranch(name: string) {
    if (
        name.length > 128 ||
        /^(?:main|head)(?:\/|$)/i.test(name) ||
        name
            .split('/')
            .some(
                (p) =>
                    !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(p) ||
                    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p) ||
                    p.includes('..') ||
                    p.endsWith('.') ||
                    p.toLowerCase().endsWith('.lock')
            )
    )
        throw new WorkspaceError(
            'Use a new branch name such as feat/chart. Main and presentation branch names are reserved.',
            409
        );
}
/**
 * Every project has a Git repository, code or not (decision 3). A project without code gets an
 * empty first commit on main when its first branch is made, so the branch is paired in Git too.
 */
function startRepository(repo: Repository, base: Head) {
    return withRepo(repo, base, async (git) => {
        const tree = (await git(['mktree'])).toString().trim();
        const commit = (await git(['commit-tree', tree], 'Start the project repository\n'))
            .toString()
            .trim();
        return advance(repo, base, git, commit, []);
    });
}
export async function createSourceBranch(repo: Repository, base: Head, name: string) {
    validateBranch(name);
    if (base.dirty)
        throw new WorkspaceError('Save main’s code as a version before branching.', 409);
    const from = base.commit ? base : await startRepository(repo, base);
    return repo.createNamed(name, { files: from.files, commit: from.commit, pack: from.pack });
}
function packet(s: string) {
    return (Buffer.byteLength(s) + 4).toString(16).padStart(4, '0') + s;
}
function result(service: string, advertise: boolean, body: Buffer) {
    const prefix = advertise ? packet('# service=' + service + '\n') + '0000' : '';
    return new Response(new Uint8Array(Buffer.concat([Buffer.from(prefix), body])), {
        headers: {
            'cache-control': 'no-store',
            'content-type': 'application/x-' + service + (advertise ? '-advertisement' : '-result')
        }
    });
}
function commands(input: Buffer) {
    let offset = 0;
    const refs = [];
    let capabilities: string[] = [];
    while (true) {
        const header = input.subarray(offset, offset + 4).toString();
        if (header === '0000') break;
        const length = parseInt(header, 16);
        if (
            !/^[0-9a-f]{4}$/i.test(header) ||
            length < 5 ||
            offset + length > input.length ||
            refs.length >= 128
        )
            throw new WorkspaceError('Invalid push');
        const [line, caps] = input
            .subarray(offset + 4, offset + length)
            .toString()
            .split('\0');
        const m = /^([a-f0-9]{40}) ([a-f0-9]{40}) (refs\/[^\s\x00-\x1f]+)$/.exec(line.trimEnd());
        if (!m) throw new WorkspaceError('Invalid ref command');
        if (!offset) capabilities = caps?.trim().split(' ') ?? [];
        refs.push({ old: m[1], next: m[2], ref: m[3] });
        offset += length;
    }
    if (!refs.length) throw new WorkspaceError('Missing Git ref');
    return { refs, capabilities };
}
/** The open Vizzy branches whose Git tip a merge commit in `old..tip` joins in (VER-60). */
async function joinedBranches(git: Git, old: string, tip: string, open: JoinedBranch[]) {
    if (!open.length) return [];
    // Each commit the push brings, with its parents. A tip already in `old` was joined before.
    const brought = (await git(['rev-list', '--parents', tip, '^' + old]))
        .toString()
        .trim()
        .split('\n')
        .map((line) => line.split(' '));
    const introduced = new Set(brought.map(([commit]) => commit));
    const joined = new Set(
        brought.filter((parents) => parents.length > 2).flatMap(([, , ...parents]) => parents)
    );
    return open.filter((b) => joined.has(b.commit) && introduced.has(b.commit));
}
/** An open Vizzy branch at the Git commit a pushed merge joined in: '' is main. */
export type JoinedBranch = { key: string; name: string; commit: string };
/**
 * Lands an accepted push on an existing branch (VER-60): `write` moves the branch's head in the
 * given transaction, and records what happened to the slides of a branch `joined` names.
 */
export type Landing = {
    branch: string;
    joined: JoinedBranch[];
    previous: string;
    candidate: Head;
    write: (session: ClientSession, slides?: PushedSlides) => Promise<Head>;
};
/** Only an explicit import into a completely empty workspace can populate main over Git. */
export function projectPushPolicy(name: string, empty: boolean, importing: boolean) {
    if (importing && (name !== 'main' || !empty))
        return 'Import requires an empty project and HEAD:main. Push an experiment instead.';
    if (name === 'main' && !importing)
        return 'Main is protected. Use git push origin HEAD:refs/heads/my-experiment and merge in Studio.';
    return null;
}
export function gitHttp(
    repo: Repository,
    base: Head,
    request: Request,
    path: string,
    push?: {
        by: string;
        reopen?: (
            ref: Repository,
            archived: Head,
            common: string,
            patch: Pick<Head, 'commit' | 'pack' | 'files' | 'lastPush'>
        ) => Promise<Head>;
        pair?: (head: Head, session: ClientSession) => Promise<void>;
        prepareBranch?: (history: string[]) => Promise<{
            origin: NonNullable<Head['origin']>;
            initialize?: Parameters<Repository['createNamed']>[2];
        }>;
        denied?: (branch: string, advice: string) => void;
        authorize: (name: string, empty: boolean) => string | null;
        land: (landing: Landing) => Promise<Head>;
        changed: (head: Head) => void;
    }
) {
    const advertise = request.method === 'GET' && path === 'info/refs';
    const service = advertise ? new URL(request.url).searchParams.get('service') : path;
    if (
        (!advertise && request.method !== 'POST') ||
        (service !== 'git-upload-pack' && service !== 'git-receive-pack')
    )
        throw new WorkspaceError('Invalid Git request');
    if (base.gitHidden) throw new WorkspaceError('Branch unavailable in Git', 404);
    return withRepo(repo, base, async (git, upload) => {
        // The project URL exposes committed refs only. A scoped repository is used only by the internal smoke harness.
        const others = repo.branch ? [] : (await repo.refs()).filter((row) => row.key);
        const updates: string[] = [];
        await packs(git).loadMany(others.filter((row) => row.commit && !row.gitHidden));
        for (const row of others) {
            if (!row.commit || row.gitHidden) continue;

            if (!/^[a-f0-9]{40}$/.test(row.commit) || /[\s\0]/.test(row.name))
                throw new WorkspaceError('Invalid Git reference');
            updates.push('update refs/heads/' + row.name + ' ' + row.commit + '\n');
        }
        if (updates.length) await git(['update-ref', '--stdin'], updates.join(''));
        let input = await limitedBody(request, 10000000);
        if (request.headers.get('content-encoding') === 'gzip')
            input = await promisify(gunzip)(input, { maxOutputLength: 10000000 }).catch(() => {
                throw new WorkspaceError(
                    'Invalid compressed Git request or expanded size exceeds 10 MB',
                    400
                );
            });
        const execute = () =>
            git(
                [
                    service.slice(4),
                    '--stateless-rpc',
                    ...(advertise ? ['--advertise-refs'] : []),
                    '.'
                ],
                input
            );
        if (advertise) return result(service, true, await execute());
        if (service === 'git-upload-pack') return upload(input, request.signal);
        // Git probes the HTTP connection with a flush-only POST before streaming
        // packs larger than http.postBuffer. It carries no ref update.
        if (input.length === 4 && input.equals(Buffer.from('0000')))
            return result(service, false, Buffer.alloc(0));
        const { refs, capabilities } = commands(input);
        function reject(reason: string) {
            // Only retain bounded ref names and fixed help text in the audit log.
            const name = refs.length === 1 ? refs[0].ref.replace(/^refs\/heads\//, '') : '';
            push?.denied?.(
                /^[a-zA-Z0-9._/-]{1,160}$/.test(name) ? name : '',
                reason.startsWith('Main is protected')
                    ? 'Push an experiment with git push origin HEAD:refs/heads/my-experiment, then merge it in Studio.'
                    : /draft|unsaved/i.test(reason)
                      ? 'Save the shared draft as a version in Studio before pushing.'
                      : /archiv|delet/i.test(reason)
                        ? 'Manage archived experiments in Versions. Ask an owner if you cannot reopen one.'
                        : /branch advanced|non-fast-forward/i.test(reason)
                          ? 'Fetch the latest changes and merge locally before pushing again.'
                          : 'Check the Git message. Push one experiment at a time using the project clone address.'
            );

            if (!capabilities.some((c) => c === 'report-status' || c === 'report-status-v2'))
                throw new WorkspaceError(reason, 409);
            const status =
                packet('unpack ok\n') +
                refs.map((r) => packet('ng ' + r.ref + ' ' + reason + '\n')).join('') +
                '0000';
            return result(
                'git-receive-pack',
                false,
                Buffer.from(
                    capabilities.includes('side-band-64k')
                        ? packet('\x01' + status) + '0000'
                        : status
                )
            );
        }
        if (refs.length !== 1) return reject('Push one branch at a time');
        const change = refs[0];
        if (!change.ref.startsWith('refs/heads/')) return reject('Only branches are supported');
        const name = change.ref.slice(11);
        if (change.next === zero)
            return reject(
                'Deleting project branches is disabled. Archive an experiment in Studio.'
            );
        const refusal = push?.authorize(
            name,
            !base.version && !base.dirty && !base.commit && !base.files.length && !others.length
        );
        if (refusal) return reject(refusal);
        if (repo.branch && name !== branchName(repo, base))
            return reject('Use the project Git URL for other branches');
        const existing = others.find((r) => r.name === name);
        if (
            existing?.gitHidden &&
            (!push?.reopen || !base.commit || base.dirty || !existing.commit || existing.dirty)
        )
            return reject(
                'Restore this archived experiment in Studio before pushing. Its drafts are safe.'
            );
        const target = existing ? repo.at(existing.key) : repo;
        const current = existing ? await target.head() : base;
        const creating = !existing && name !== branchName(repo, base);
        try {
            if (creating) {
                validateBranch(name);
                if (
                    others.some(
                        (r) => name.startsWith(r.name + '/') || r.name.startsWith(name + '/')
                    )
                )
                    return reject('Conflicting branch name');
            } else {
                if (current.dirty)
                    return reject('Save the shared draft as a version in Studio first.');
                if (
                    change.old !== (existing?.gitHidden ? zero : current.commit || zero) ||
                    (existing && current.version !== existing.version)
                )
                    return reject('Branch advanced. Fetch and retry');
            }
            if (creating && change.old !== zero) return reject('Unknown source branch');
            const bytes = await execute();
            const tip = (await git(['rev-parse', '--verify', change.ref + '^{commit}']))
                .toString()
                .trim();
            if (tip !== change.next) return reject('Git did not accept the requested commit');
            if (existing?.gitHidden) {
                try {
                    await git(['merge-base', '--is-ancestor', current.commit, tip]);
                } catch {
                    return reject(
                        'This push would lose archived code. Restore in Studio first or use a new branch name.'
                    );
                }
            }
            if (change.old !== zero) {
                try {
                    await git(['merge-base', '--is-ancestor', change.old, tip]);
                } catch {
                    return reject('Non-fast-forward update. Merge locally and retry');
                }
            }
            const files = await importTree(target, git, tip);
            const lastPush = push && {
                by: push.by,
                commit: tip,
                version: creating ? 1 : current.version + 1
            };
            // A new branch may start before main or import unrelated history.
            const reuse =
                !creating ||
                (current.commit &&
                    (await git(['merge-base', '--all', current.commit, tip], '', [0, 1]))
                        .toString()
                        .trim() === current.commit);
            const pack = await packs(git).save(tip, reuse ? current : undefined);
            const patch = { commit: tip, pack, dirty: false, files: revised(current, files) };
            let written: Head;
            if (existing?.gitHidden && push?.reopen) {
                const common = (await git(['merge-base', '--all', base.commit, tip], '', [0, 1]))
                    .toString()
                    .trim();
                if (!/^[0-9a-f]{40}$/.test(common))
                    return reject(
                        'No unique starting commit on main. Restore the experiment in Studio.'
                    );
                written = await push.reopen(target, current, common, {
                    ...patch,
                    lastPush: { ...lastPush!, version: current.version + 2 }
                });
            } else if (creating) {
                const plan = push?.prepareBranch
                    ? await push.prepareBranch(
                          (await git(['rev-list', '--first-parent', '--max-count=1024', tip]))
                              .toString()
                              .trim()
                              .split('\n')
                      )
                    : undefined;
                written = await repo.createNamed(
                    name,
                    { commit: tip, pack, files, lastPush, origin: plan?.origin },
                    async (key, session, head) => {
                        await plan?.initialize?.(key, session, head);
                        await push?.pair?.(head, session);
                    }
                );
            }
            // Development tools push without a person: no activity, and no slides follow.
            else if (!push) written = await target.save(current, patch);
            else {
                const moves = current.commit ? await renames(git, current, tip, files) : [];
                // A scoped repository sees no other branch, so it joins none.
                const open: JoinedBranch[] = repo.branch
                    ? []
                    : [
                          ...(existing && base.commit
                              ? [{ key: '', name: 'main', commit: base.commit }]
                              : []),
                          ...others
                              .filter((r) => !r.gitHidden && r.commit && r.key !== existing?.key)
                              .map((r) => ({ key: r.key!, name: r.name, commit: r.commit }))
                      ];
                written = await push.land({
                    branch: existing?.key ?? repo.branch ?? '',
                    previous: current.commit,
                    candidate: { ...current, ...patch, version: current.version + 1 },
                    joined:
                        change.old === zero ? [] : await joinedBranches(git, change.old, tip, open),
                    write: async (session, slides) => {
                        const next = await target.stage(
                            current,
                            {
                                ...patch,
                                moves,
                                lastPush: { ...lastPush!, ...(slides ? { slides } : {}) }
                            },
                            session,
                            {
                                by: push.by,
                                initialize: !current.version && !repo.branch && !existing
                            }
                        );
                        if (!slides) await push.pair?.(next, session);
                        return next;
                    }
                });
            }
            push?.changed(written);
            return result(service, false, bytes);
        } catch (error) {
            if (error instanceof WorkspaceError) return reject(error.message);
            if ((error as { code?: number }).code === 11000)
                return reject('Concurrent branch creation. Fetch and retry');
            throw error;
        }
    });
}
/** An explicit null base preserves a slide-only version even if the source has since gained code. */
export async function forkSource(
    source: Repository,
    name: string,
    pinned?: { source: string; pack?: string } | null,
    initialize?: Parameters<Repository['createNamed']>[2],
    origin?: Head['origin']
) {
    validateBranch(name);
    if (pinned === null)
        return source.createNamed(name, { files: [], commit: '', pack: '', origin }, initialize);
    const base = await source.head();
    const commit = pinned ? pinned.source : base.commit;
    if (!commit && !pinned) return createSourceBranch(source, base, name);
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new WorkspaceError('Invalid source revision');
    return withRepo(source, { ...base, pack: pinned?.pack ?? base.pack, commit }, async (git) => {
        const files = await importTree(source, git, commit);
        const pack =
            pinned?.pack ?? (base.commit === commit ? base.pack : await packs(git).save(commit));
        return source.createNamed(name, { files, commit, pack, origin }, initialize);
    });
}

/** Loads another branch's history into an open repository, once per pack. */
async function loadBranch(git: Git, head: Head, ref: string) {
    if (!head.commit) return false;
    await packs(git).load(head);
    await git(['update-ref', ref, head.commit]);
    return true;
}

/**
 * How many code versions each branch has that main does not (ahead), and main has that the
 * branch does not (behind), counted from where they split (VER-18).
 */
export function divergence(
    main: Repository,
    mainHead: Head,
    branches: { key: string; head: Head }[]
) {
    return withRepo(main, mainHead, async (git) => {
        const counts = new Map<string, { ahead: number; behind: number }>();
        for (const { key, head } of branches) {
            if (!(await loadBranch(git, head, 'refs/compare/' + key))) continue;
            if (!mainHead.commit) {
                const ahead = Number((await git(['rev-list', '--count', head.commit])).toString());
                counts.set(key, { ahead, behind: 0 });
                continue;
            }
            const [behind, ahead] = (
                await git([
                    'rev-list',
                    '--left-right',
                    '--count',
                    mainHead.commit + '...' + head.commit
                ])
            )
                .toString()
                .trim()
                .split(/\s+/)
                .map(Number);
            counts.set(key, { ahead, behind });
        }
        return counts;
    });
}

export type SourceMerge =
    | { kind: 'in-main' }
    | {
          kind: 'fast-forward' | 'merge';
          commit: string;
          pack: string;
          files: Head['files'];
          moves: NonNullable<Head['moves']>;
      }
    | {
          kind: 'conflict';
          paths: string[];
          files: Map<string, NonNullable<import('~/lib/mergeReview').ConflictItem['file']>>;
      };

/** Bound the entire review as well as each blob. Large assets use whole-side choices. */
async function readConflicts(
    git: Git,
    paths: string[],
    base: string,
    main: string,
    branch: string,
    tree: string
) {
    const files = new Map<string, NonNullable<import('~/lib/mergeReview').ConflictItem['file']>>();
    let budget = 512000;
    for (const path of paths) {
        if (budget <= 0) break;
        if (path.startsWith('assets/') || path.startsWith('vendor/')) continue;
        const read = async (source: string) => {
            if (!source) return '';
            const entry = source + ':' + checkPath(path);
            const size = Number((await git(['cat-file', '-s', entry])).toString());
            if (!Number.isSafeInteger(size) || size > 64000 || size > budget) return;
            budget -= size;
            return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
                await git(['cat-file', 'blob', entry])
            );
        };
        try {
            const left = await read(main),
                right = await read(branch),
                original = await read(base),
                combined = await read(tree);
            if (
                left !== undefined &&
                right !== undefined &&
                original !== undefined &&
                combined !== undefined
            )
                files.set(path, { main: left, branch: right, base: original, combined });
        } catch {
            // Delete/modify and non-text conflicts offer whole-side choices.
        }
    }
    return files;
}

/** `tree` with each path as it is in the chosen side's commit, or without it if it isn't there. */
async function choose(
    git: Git,
    tree: string,
    paths: string[],
    side: (path: string) => string,
    manual: Record<string, string>
) {
    await git(['read-tree', tree]);
    const lines = [];
    for (const path of paths) {
        checkPath(path);
        if (Object.hasOwn(manual, path)) {
            const text = manual[path]!;
            if (
                Buffer.byteLength(text) > editorLimit ||
                /^(?:<<<<<<< |=======\r?$|>>>>>>> )/m.test(text)
            )
                throw new WorkspaceError(
                    'Check the size and remove conflict markers in ' + path,
                    409
                );
            const blob = (await git(['hash-object', '-w', '--stdin'], text)).toString().trim();
            lines.push('100644 ' + blob + '\t' + path);
            continue;
        }
        const [entry] = (await git(['ls-tree', '-z', side(path), '--', path]))
            .toString()
            .split('\0')
            .filter(Boolean);
        const m = entry && /^(100644) blob ([a-f0-9]{40})\t/.exec(entry);
        lines.push(m ? m[1] + ' ' + m[2] + '\t' + path : '0 ' + '0'.repeat(40) + '\t' + path);
    }
    await git(['update-index', '--index-info'], lines.join('\n') + '\n');
    return (await git(['write-tree'])).toString().trim();
}

/**
 * Merges a branch's code into main's without writing main (VER-23). Main's history already
 * holding the branch's tip needs nothing; main not having moved since they split moves main to
 * the branch's tip; otherwise Git merges the two three-way, and overlapping changes are returned
 * as conflicting paths. The result is checked as any pushed tree is.
 */
export async function mergeSource(
    main: Repository,
    mainHead: Head,
    branch: Head,
    message: string,
    /** For a file both sides changed: keep main's version of it or the branch's (VER-22). */
    choices: Record<string, 'main' | 'branch'> = {},
    author?: StudioAuthor,
    manual: Record<string, string> = {}
): Promise<SourceMerge> {
    if (mainHead.dirty || branch.dirty)
        throw new WorkspaceError('Save the code as a version first.', 409);
    return withRepo(main, mainHead, async (git) => {
        if (!(await loadBranch(git, branch, 'refs/merging/branch'))) return { kind: 'in-main' };
        let commit = branch.commit;
        let kind: 'fast-forward' | 'merge' = 'fast-forward';
        if (mainHead.commit) {
            const base = (await git(['merge-base', mainHead.commit, branch.commit], '', [0, 1]))
                .toString()
                .trim();
            if (base === branch.commit) return { kind: 'in-main' };
            if (base !== mainHead.commit) {
                const [tree, ...paths] = (
                    await git(
                        [
                            'merge-tree',
                            '--write-tree',
                            '--name-only',
                            '-z',
                            '--no-messages',
                            '--allow-unrelated-histories',
                            mainHead.commit,
                            branch.commit
                        ],
                        '',
                        [0, 1]
                    )
                )
                    .toString()
                    .split('\0')
                    .filter(Boolean);
                const conflicted = [...new Set(paths)].sort();
                const open = conflicted.filter(
                    (path) => !Object.hasOwn(choices, path) && !Object.hasOwn(manual, path)
                );
                if (open.length)
                    return {
                        kind: 'conflict',
                        paths: open,
                        files: await readConflicts(
                            git,
                            open,
                            base,
                            mainHead.commit,
                            branch.commit,
                            tree
                        )
                    };
                const resolved = conflicted.length
                    ? await choose(
                          git,
                          tree,
                          conflicted,
                          (path) => (choices[path] === 'main' ? mainHead.commit : branch.commit),
                          manual
                      )
                    : tree;
                commit = (
                    await git(
                        ['commit-tree', resolved, '-p', mainHead.commit, '-p', branch.commit],
                        withTrailer(message, author),
                        [0],
                        author
                    )
                )
                    .toString()
                    .trim();
                kind = 'merge';
            }
        }
        const files = await importTree(main, git, commit);
        const pack =
            kind === 'fast-forward' ? branch.pack : await packs(git).save(commit, mainHead);
        const moves = mainHead.commit ? await renames(git, mainHead, commit, files) : [];
        return { kind, commit, pack, files: revised(mainHead, files), moves };
    });
}

/**
 * The branch's code as it was at an earlier commit of its history, to build a saved version's
 * own code. The branch's current code when that is the commit.
 */
export async function codeAt(repo: Repository, commit: string): Promise<Head> {
    const head = await repo.head();
    if (head.commit === commit && !head.dirty) return head;
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new WorkspaceError('Invalid source revision');
    const files = await withRepo(repo, { ...head, commit }, (git) => importTree(repo, git, commit));
    return { ...head, commit, files, dirty: false };
}

// A saved version can outlive its original branch. Check all surviving refs
// and pinned packs together without changing the repository or checking out code.
export async function verifySourceHistory(
    repo: Repository,
    heads: Head[],
    sources: string[],
    pins: { source: string; pack?: string }[],
    blobIds: ReadonlyMap<string, string>
) {
    const blank: Head = { _id: repo.id, commit: '', pack: '', files: [], version: 0, dirty: false };
    await withRepo(repo, blank, async (git) => {
        let i = 0;
        const roots = [
            ...heads.filter((h) => h.commit),
            ...pins
                .filter((p) => p.pack)
                .map((p) => ({ ...blank, pack: p.pack!, commit: p.source }))
        ];
        for (const root of roots) {
            if (!/^[a-f0-9]{40}$/.test(root.commit) || !/^[a-f0-9]{64}$/.test(root.pack))
                throw Error('Invalid Git reference');
            await loadBranch(git, root, 'refs/verify/' + i++);
        }
        if (roots.length) await git(['fsck', '--connectivity-only', '--no-dangling']);
        // Compare paths and Git blob IDs directly. importTree would write objects during a dry run.
        for (const head of heads) {
            if (head.dirty) continue;
            const tree = head.commit ? await treeBlobs(git, head.commit, true) : [];
            const byPath = new Map(tree.map((item) => [item.path, item.hash]));
            if (
                tree.length !== head.files.length ||
                head.files.some((f) => byPath.get(f.path) !== blobIds.get(f.hash))
            )
                throw Error('Clean workspace does not match its Git commit');
        }
        const reachable = new Set((await git(['rev-list', '--all'])).toString().trim().split('\n'));
        if (sources.some((s) => !reachable.has(s))) throw Error('Unreachable source');
    });
}

type SavedCode = { branch: string; sourceCommit: string | null };
const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
/** Compare only recorded commits from this project. Reconstruct in a private temporary Git directory.
 * No importTree or workspace writes. Load file contents only on an explicit selection. */
export async function compareSavedCode(
    repo: Repository,
    from: SavedCode,
    to: SavedCode,
    path?: string,
    summaryOnly = false
) {
    if (path !== undefined) checkPath(path);
    const left = from.sourceCommit,
        right = to.sourceCommit;
    if (left === right && path === undefined) return { files: [], conflicts: [] };
    const main = await repo.head();
    return withRepo(repo, main, async (git) => {
        for (const v of [from, to]) {
            if (!v.sourceCommit) continue;
            if (!/^[0-9a-f]{40}$/.test(v.sourceCommit))
                throw new WorkspaceError('Invalid saved code revision', 409);
            if (v.branch)
                await loadBranch(
                    git,
                    await repo.at(v.branch).head(),
                    'refs/heads/compare-' + v.branch
                );
        }
        if (path !== undefined) {
            const read = async (commit: string | null) => {
                if (!commit) return '';
                const line = (
                    await git(['--literal-pathspecs', 'ls-tree', '-z', commit, '--', path])
                ).toString();
                if (!line) return '';
                const blob = /^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(line)?.[1];
                if (!blob || Number((await git(['cat-file', '-s', blob])).toString()) > editorLimit)
                    return null;
                const bytes = await git(['cat-file', 'blob', blob]);
                if (bytes.includes(0)) return null;
                try {
                    return new TextDecoder('utf8', { fatal: true }).decode(bytes);
                } catch {
                    return null;
                }
            };
            return { before: await read(left), after: await read(right) };
        }
        const entries = (
            await git([
                'diff',
                '--numstat',
                '--no-renames',
                '--no-ext-diff',
                '--no-textconv',
                '-z',
                left ?? emptyTree,
                right ?? emptyTree,
                '--'
            ])
        )
            .toString()
            .split('\0')
            .filter(Boolean);
        const files = entries.map((row) => {
            const [added, removed, path] = row.split('\t');
            return {
                path: checkPath(path!),
                added: added === '-' ? null : Number(added),
                removed: removed === '-' ? null : Number(removed)
            };
        });
        const conflicts =
            !summaryOnly && left && right
                ? (
                      await git(
                          [
                              'merge-tree',
                              '--write-tree',
                              '--name-only',
                              '-z',
                              '--no-messages',
                              '--allow-unrelated-histories',
                              left,
                              right
                          ],
                          '',
                          [0, 1]
                      )
                  )
                      .toString()
                      .split('\0')
                      .filter(Boolean)
                      .slice(1)
                : [];
        return { files, conflicts };
    });
}
