import { createHash, randomUUID } from 'node:crypto';

import type { ClientSession, Collection, MongoClient } from 'mongodb';

import type { ObjectStore } from '~/lib/assetStorage';
import { validWorkspacePath } from '~/lib/workspacePath';

import { entryId } from '../../../../../packages/sdk/discovery';
export type InitialCommit = (session: ClientSession, commit: string) => Promise<void>;
export type FileEntry = {
    path: string;
    hash: string;
    size: number;
    identity?: string;
    draft?: string;
    seed?: string;
    resolvedBy?: string;
    revision?: string;
};
export type Activity = {
    _id: string;
    at: Date;
    by: string;
    version: number;
    commit: string;
    path?: string;
    /** The experiment merged into main by this change. */
    merged?: string;
};
/**
 * What a push did with the slides of the Vizzy branch it merged in Git (VER-60): merged them,
 * or left them for Studio because both sides changed the same thing (`conflicts`) or the
 * branches' slide histories couldn't be joined. `archived` says whether that branch was archived.
 */
export type PushedSlides = {
    from: string;
    merged: boolean;
    conflicts: number;
    archived: boolean;
    reason?: string;
};
export type ExperimentOrigin = {
    by: string;
    at: number;
    via: 'studio' | 'git';
    automatic?: boolean;
    snapshot?: string;
    pinnedSource?: string;
    baseVersion?: string | null;
    /** A Git commit can back multiple versions of the slides. */
    pending?: boolean;
    candidates?: string[];
};
export type Head = {
    lastVisit?: number;
    idleArchive?: number;
    lastArchive?: { reason: 'manual' | 'merged'; by: string; at: number };
    origin?: ExperimentOrigin;
    moves?: { from: string; to: string }[];
    lastPush?: { by: string; commit: string; version: number; slides?: PushedSlides };
    refName?: string;
    description?: string;
    reopened?: { baseVersion: string; number: number; by: string; at: number };
    gitHidden?: boolean;
    mergeFence?: string;
    _id: string;
    version: number;
    commit: string;
    pack: string;
    files: FileEntry[];
    dirty: boolean;
};
export type Stored = { _id: string; data: string };
export type WorkspaceDB = {
    client: MongoClient;
    reviews?: Collection<import('./mergeReviews').Review>;
    activity?: Collection<Activity>;
    heads: Collection<Head>;
    gitReceipts?: Collection<import('@repo/db/project-library').GitObjectReceipt>;
    objects: Collection<Stored>;
};
export class WorkspaceError extends Error {
    constructor(
        message: string,
        readonly status = 400
    ) {
        super(message);
    }
}
/** This server can't run code at all, so nothing that needs code (a build) can run here. */
export class CodeUnavailable extends WorkspaceError {
    constructor() {
        super('Server code can’t run on this Vizzy server.', 503);
    }
}
export const conflict = () =>
    new WorkspaceError('Someone else changed the code. Reload, then save again.', 409);
export const digest = (bytes: Uint8Array | string) =>
    createHash('sha256').update(bytes).digest('hex');
export function checkPath(path: string) {
    if (!validWorkspacePath(path))
        throw new WorkspaceError('Use a relative source path without reserved filenames');
    return path;
}
export const assetLimit = 8_000_000;
export const editorLimit = 256_000;
function fileLimit(path: string) {
    return path.startsWith('assets/')
        ? assetLimit
        : /^vendor\/[-a-zA-Z0-9_]+\.js$/.test(path)
          ? 1_500_000
          : editorLimit;
}
export function validateTree(files: FileEntry[]) {
    if (
        files.length > 200 ||
        files.reduce((n, f) => n + (f.path.startsWith('assets/') ? 0 : f.size), 0) > 2_000_000 ||
        files.reduce((n, f) => n + f.size, 0) > 9_000_000 ||
        files.some((f) => f.size > fileLimit(f.path)) ||
        JSON.stringify(files).length > 6000000
    )
        throw new WorkspaceError('Source workspace exceeds its limit', 413);
    const seen = new Set<string>();
    for (const { path } of files) {
        const key = checkPath(path).toLowerCase();
        if (
            seen.has(key) ||
            [...seen].some((p) => p.startsWith(key + '/') || key.startsWith(p + '/'))
        )
            throw new WorkspaceError('Conflicting file paths');
        seen.add(key);
    }
}
const majority = { writeConcern: { w: 'majority' as const } };
export function repository(
    db: WorkspaceDB,
    storage: ObjectStore | null,
    id: string,
    branch?: string
) {
    if (branch && !/^[a-f0-9]{32}$/.test(branch)) throw new WorkspaceError('Invalid source branch');
    const headId = branch ? id + ':' + branch : id;
    function requireOpen(head: Head) {
        if (head.gitHidden)
            throw new WorkspaceError(
                'This experiment is archived. Restore it before editing.',
                409
            );
    }
    if (!/^[a-f0-9]{24}$/.test(id)) throw new WorkspaceError('Invalid project');
    async function put(data: Uint8Array, git?: 'pack' | 'index') {
        const hash = digest(data);
        const key = 'workspaces/' + id + '/objects/' + hash;
        if (data.length > 10000000) throw new WorkspaceError('Object exceeds 10 MB', 413);
        // Record the allocation before writing any pack bytes. A failed CAS or a
        // crashed process may leave an object without any reachable ref.
        if (git && db.gitReceipts) {
            const filter = { _id: id + ':' + hash, schema: 1 as const };
            const receipt = {
                $set: { project: id, kind: git, bytes: data.length },
                $currentDate: { written: true as const }
            };
            try {
                await db.gitReceipts.updateOne(filter, receipt, { upsert: true, ...majority });
            } catch (error) {
                // Two gateways can prepare the same pack concurrently. Recheck the
                // schema instead of overwriting a newer receipt on a duplicate key.
                if (
                    (error as { code?: number }).code !== 11000 ||
                    !(await db.gitReceipts.updateOne(filter, receipt, majority)).matchedCount
                )
                    throw error;
            }
        }
        if (storage) await storage.put(key, new Blob([new Uint8Array(data)]));
        else
            await db.objects.updateOne(
                { _id: key },
                { $setOnInsert: { data: Buffer.from(data).toString('base64') } },
                { upsert: true, ...majority }
            );
        return hash;
    }
    async function read(hash: string) {
        const key = 'workspaces/' + id + '/objects/' + hash;
        const bytes = storage
            ? Buffer.from(await (await storage.read(key)).arrayBuffer())
            : Buffer.from((await db.objects.findOne({ _id: key }))?.data ?? '', 'base64');
        if (digest(bytes) !== hash) throw new WorkspaceError('Workspace object unavailable', 503);
        return bytes;
    }
    async function entry(path: string, text: string): Promise<FileEntry> {
        checkPath(path);
        const data = Buffer.from(text);
        if (data.length > fileLimit(path) || text.includes('\0') || data.toString() !== text)
            throw new WorkspaceError('Use UTF-8 and respect the workspace file size limit');
        const identity = entryId(text);
        return {
            path,
            hash: await put(data),
            size: data.length,
            ...(identity ? { identity } : {})
        };
    }
    async function head() {
        // The transaction fence is internal. It must never appear as a change to Git.
        const found = await db.heads.findOne(
            { _id: headId },
            { projection: { mergeFence: 0, slideFence: 0 }, readConcern: { level: 'majority' } }
        );
        return (
            found ??
            ({ _id: headId, version: 0, files: [], dirty: false, pack: '', commit: '' } as Head)
        );
    }
    /** A clean source does not call stage(), but must still be part of the save snapshot. */
    async function assertHead(expected: Head, session: ClientSession) {
        if (expected.version && !expected.dirty) {
            if (!(await fenceHead(expected, session))) throw conflict();
            return;
        }
        const actual = await db.heads.findOne(
            { _id: headId },
            { session, projection: { version: 1, commit: 1, dirty: 1 } }
        );
        if (
            (actual?.version ?? 0) !== expected.version ||
            (actual?.commit ?? '') !== expected.commit ||
            !!actual?.dirty !== !!expected.dirty
        )
            throw conflict();
    }
    /** Include an otherwise read-only ref in the transaction's write set. */
    async function fenceHead(expected: Head, session: ClientSession) {
        const { matchedCount } = await db.heads.updateOne(
            {
                _id: headId,
                version: expected.version,
                commit: expected.commit,
                gitHidden: { $ne: true },
                dirty: { $ne: true }
            },
            { $set: { mergeFence: crypto.randomUUID() } },
            { session }
        );
        return matchedCount === 1;
    }
    async function activity(before: number) {
        if (!db.activity) return [];
        return db.activity
            .find({ _id: { $gt: headId + '/', $lt: eventKey(headId, before) } })
            .sort({ _id: -1 })
            .limit(30)
            .toArray();
    }
    function eventKey(source: string, version: number) {
        return source + '/' + String(version).padStart(16, '0');
    }
    async function record(
        next: Head,
        by: string,
        path: string | undefined,
        session: ClientSession,
        merged?: string
    ) {
        if (!db.activity) throw Error('Missing workspace activity storage');
        await db.activity.insertOne(
            {
                _id: eventKey(next._id, next.version),
                at: new Date(),
                by,
                version: next.version,
                commit: next.commit,
                path,
                ...(merged ? { merged } : {})
            },
            { session }
        );
    }
    /**
     * Writes a new head version inside the caller's transaction, with who did it in the
     * activity, so it lands together with the caller's other writes or not at all.
     */
    async function stage(
        base: Head,
        patch: Partial<
            Pick<Head, 'files' | 'pack' | 'commit' | 'dirty' | 'lastPush' | 'moves' | 'reopened'>
        >,
        session: ClientSession,
        event: { by: string; path?: string; merged?: string; initialize?: boolean }
    ) {
        requireOpen(base);
        if (event.initialize) await reserveEmpty(session);
        const next = { ...base, ...patch, version: base.version + 1 };
        validateTree(next.files);
        const result = await db.heads.updateOne(
            { _id: headId, version: base.version },
            {
                $set: {
                    ...patch,
                    version: next.version,
                    ...(base.version
                        ? {}
                        : {
                              files: next.files,
                              commit: next.commit,
                              pack: next.pack,
                              dirty: next.dirty
                          })
                }
            },
            {
                session,
                upsert: base.version === 0
            }
        );
        if (!result.matchedCount && !result.upsertedCount) throw conflict();
        await record(next, event.by, event.path, session, event.merged);
        return next;
    }
    async function reserveEmpty(session: ClientSession) {
        await db.heads.updateOne(
            { _id: id + '#refs' },
            { $inc: { version: 1 } },
            { session, upsert: true }
        );
        if (
            await db.heads.findOne(
                { _id: { $regex: '^' + id + '(?::|$)' } },
                { session, projection: { _id: 1 } }
            )
        )
            throw conflict();
    }
    async function save(
        base: Head,
        patch: Partial<Pick<Head, 'files' | 'pack' | 'commit' | 'dirty' | 'lastPush' | 'moves'>>,
        initialize?: InitialCommit,
        resolution?: { by: string; path: string }
    ) {
        requireOpen(base);
        const next = { ...base, ...patch, version: base.version + 1 };
        validateTree(next.files);
        try {
            if (initialize) {
                // Serialize the first clone with createNamed. A first push to
                // main or an editor draft races on the same versioned head.
                if (branch || base.version || !next.commit) throw conflict();
                return await db.client.withSession((session) =>
                    session.withTransaction(
                        async () => {
                            await reserveEmpty(session);
                            await db.heads.insertOne(next, { session });
                            await initialize(session, next.commit);
                            return next;
                        },
                        { ...majority, readConcern: { level: 'snapshot' } }
                    )
                );
            }
            const by = resolution?.by ?? patch.lastPush?.by;
            if (by) {
                return await db.client.withSession((session) =>
                    session.withTransaction(
                        () => stage(base, patch, session, { by, path: resolution?.path }),
                        { ...majority, readConcern: { level: 'snapshot' } }
                    )
                );
            }
            const result = await db.heads.updateOne(
                { _id: headId, version: base.version },
                {
                    $set: {
                        ...patch,
                        version: next.version,
                        ...(base.version
                            ? {}
                            : {
                                  files: next.files,
                                  commit: next.commit,
                                  pack: next.pack,
                                  dirty: next.dirty
                              })
                    }
                },
                {
                    upsert: base.version === 0,
                    ...majority
                }
            );
            if (!result.matchedCount && !result.upsertedCount) throw conflict();
            return next;
        } catch (e) {
            if ((e as { code: number }).code === 11000) throw conflict();
            throw e;
        }
    }
    function at(key?: string): Repository {
        return repository(db, storage, id, key);
    }
    async function refs() {
        const rows = await db.heads
            .find(
                { _id: { $regex: '^' + id + '(?::[a-f0-9]{32})?$' } },
                {
                    projection: {
                        _id: 1,
                        commit: 1,
                        pack: 1,
                        version: 1,
                        dirty: 1,
                        refName: 1,
                        description: 1,
                        reopened: 1,
                        origin: 1,
                        lastVisit: 1,
                        idleArchive: 1,
                        lastArchive: 1,
                        gitHidden: 1
                    },
                    readConcern: { level: 'majority' }
                }
            )
            .toArray();
        return rows.map((row) => {
            const key = row._id === id ? undefined : row._id.slice(25);
            return {
                key,
                gitHidden: row.gitHidden,
                origin: row.origin,
                lastVisit: row.lastVisit,
                idleArchive: row.idleArchive,
                lastArchive: row.lastArchive,
                description: row.description,
                reopened: row.reopened,
                name: row.refName ?? (key ? 'legacy-' + key : 'main'),
                commit: row.commit,
                pack: row.pack,
                version: row.version,
                dirty: row.dirty
            };
        });
    }
    // The namespace counter serializes concurrent foo and foo/bar creations.
    // Existing heads still use independent compare-and-swap writes.
    async function createNamed(
        name: string,
        patch: Pick<Head, 'files' | 'commit' | 'pack' | 'lastPush' | 'origin'>,
        initialize?: (key: string, session: ClientSession, head: Head) => Promise<void>
    ) {
        validateTree(patch.files);
        const key = randomUUID().replaceAll('-', '');
        const created: Head = {
            _id: id + ':' + key,
            version: 1,
            dirty: false,
            refName: name,
            ...(patch.origin ? { origin: patch.origin } : {}),
            files: patch.files,
            commit: patch.commit,
            pack: patch.pack,
            lastPush: patch.lastPush
        };
        await db.client.withSession((session) =>
            session.withTransaction(
                async () => {
                    await reserveRef(name, session);
                    await db.heads.insertOne(created, { session });
                    await initialize?.(key, session, created);
                    if (created.lastPush)
                        await record(created, created.lastPush.by, undefined, session);
                },
                { ...majority, readConcern: { level: 'snapshot' } }
            )
        );
        return created;
    }
    async function reserveRef(
        name: string,
        session: ClientSession,
        exclude?: string,
        activating = true
    ) {
        await db.heads.updateOne(
            { _id: id + '#refs' },
            { $inc: { version: 1 } },
            { session, upsert: true }
        );
        const names = await db.heads
            .find(
                { _id: { $regex: '^' + id + ':' }, refName: { $exists: true } },
                { session, projection: { refName: 1, gitHidden: 1 } }
            )
            .toArray();
        if (
            activating &&
            names.filter((row) => !row.gitHidden && row._id !== exclude).length >= 128
        )
            throw new WorkspaceError(
                'This project has too many experiments. Archive one first.',
                409
            );
        const normalized = name.toLowerCase();
        for (const row of names) {
            if (row._id === exclude) continue;
            const n = row.refName!.toLowerCase();
            if (
                n === normalized ||
                n.startsWith(normalized + '/') ||
                normalized.startsWith(n + '/')
            )
                throw new WorkspaceError('Conflicting branch name', 409);
        }
    }
    async function setBase(base: Head, version: string, session: ClientSession) {
        requireOpen(base);
        if (!branch || !base.origin?.pending || base._id !== headId) throw conflict();
        const { pending: _pending, candidates: _candidates, ...origin } = base.origin;
        const next = {
            ...base,
            origin: { ...origin, baseVersion: version },
            version: base.version + 1
        };
        const result = await db.heads.updateOne(
            { _id: headId, version: base.version, 'origin.pending': true },
            { $set: { origin: next.origin, version: next.version } },
            { session }
        );
        if (!result.matchedCount) throw conflict();
        return next;
    }
    async function changeRef(
        base: Head,
        change:
            | { name: string; description?: string }
            | { hidden: boolean; archive?: Head['lastArchive'] },
        session: ClientSession
    ) {
        if (!branch || !base.refName || base._id !== headId)
            throw new WorkspaceError(
                'Main and the version a display uses can’t be changed here. Start an experiment, then merge it.',
                409
            );
        const name = 'name' in change ? change.name : base.refName;
        if (base.gitHidden && 'name' in change)
            throw new WorkspaceError('Restore this experiment before renaming it.', 409);
        await reserveRef(
            name,
            session,
            headId,
            !!base.gitHidden && 'hidden' in change && !change.hidden
        );
        const next = {
            ...base,
            refName: name,
            ...('description' in change ? { description: change.description } : {}),
            ...('hidden' in change
                ? {
                      gitHidden: change.hidden,
                      ...(change.hidden && change.archive ? { lastArchive: change.archive } : {})
                  }
                : {}),
            version: base.version + 1
        };
        const result = await db.heads.updateOne(
            { _id: headId, version: base.version, refName: base.refName },
            {
                $set: {
                    refName: name,
                    version: next.version,
                    ...('description' in change ? { description: change.description } : {}),
                    ...('hidden' in change
                        ? {
                              gitHidden: change.hidden,
                              ...(change.hidden && change.archive
                                  ? { lastArchive: change.archive }
                                  : {})
                          }
                        : {})
                }
            },
            { session }
        );
        if (!result.matchedCount) throw conflict();
        return next;
    }
    async function source(files: FileEntry[]) {
        const tree = new Map<string, string>();
        for (let i = 0; i < files.length; i += 8)
            await Promise.all(
                files
                    .slice(i, i + 8)
                    .map(async (f) => tree.set(f.path, (await read(f.hash)).toString()))
            );
        return tree;
    }
    return {
        id,
        branch,
        head,
        assertHead,
        fenceHead,
        activity,
        save,
        stage,
        put,
        read,
        entry,
        source,
        refs,
        createNamed,
        changeRef,
        setBase,
        at
    };
}
export type Repository = ReturnType<typeof repository>;
