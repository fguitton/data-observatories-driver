import { ObjectId, type Db, type ClientSession, type Document } from 'mongodb';

import { workspaceSettings } from '../workspaceSettings';

export const sequences = (db: Db) =>
    db.collection<{ _id: string; last: number }>('versionSequences');
export const validNumber = (n: unknown): n is number =>
    typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

type Link = { stageId: string; commitId: string };
type Snapshot = {
    projectId: string | ObjectId;
    versionId?: string;
    parentId?: string | ObjectId | null;
    mergeParentId?: string | ObjectId | null;
    stageId: string;
};

/** Only direct, recorded snapshot edges are evidence. An unpaired edge is not a root. */
function ancestry(project: string, links: Link[], snapshots: Map<string, Snapshot>) {
    const first = new Set<string>(),
        second = new Set<string>();
    for (const link of links) {
        const row = snapshots.get(link.commitId);
        if (!row || String(row.projectId) !== project || row.stageId !== link.stageId) return null;
        for (const [key, bucket] of [
            ['parentId', first],
            ['mergeParentId', second]
        ] as const) {
            if (!row[key]) continue;
            const parent = snapshots.get(String(row[key]));
            if (
                !parent?.versionId ||
                parent.stageId !== row.stageId ||
                String(parent.projectId) !== project
            )
                return null;
            bucket.add(parent.versionId);
        }
    }
    return [...new Set([...first, ...second])];
}

export async function versionParents(
    db: Db,
    session: ClientSession,
    project: string,
    links: Link[]
) {
    const snapshots = new Map<string, Snapshot>();
    const load = async (ids: string[]) => {
        if (!ids.length) return;
        const rows = await db
            .collection('commits')
            .find(
                { _id: { $in: ids.map((id) => new ObjectId(id)) } },
                {
                    session,
                    projection: {
                        projectId: 1,
                        stageId: 1,
                        versionId: 1,
                        parentId: 1,
                        mergeParentId: 1
                    }
                }
            )
            .toArray();
        for (const row of rows) snapshots.set(String(row._id), row as unknown as Snapshot);
    };
    await load(links.map((link) => link.commitId));
    await load(
        [...snapshots.values()].flatMap((s) =>
            [s.parentId, s.mergeParentId].filter(Boolean).map(String)
        )
    );
    return ancestry(project, links, snapshots);
}

/** Preflight is read-only. Allocation uses a stable order only to assign labels,
 * never to infer source code, settings or an ancestor. Partial retries retain every assigned label.
 */
export async function numberVersions(db: Db, apply = false) {
    const failures: string[] = [];
    let pending = 0;
    const versions = db.collection('versions');
    const counters = sequences(db);
    for (const project of await versions.distinct('projectId')) {
        if (typeof project !== 'string' || !/^[a-f0-9]{24}$/.test(project)) {
            failures.push('Invalid version project');
            continue;
        }
        const rows = await versions
            .find(
                { projectId: project },
                {
                    projection: {
                        _version: 1,
                        pendingNumber: 1,
                        number: 1,
                        createdAt: 1,
                        snapshots: 1,
                        configuration: 1,
                        parents: 1
                    }
                }
            )
            .sort({ createdAt: 1, _id: 1 })
            .toArray();
        const ids = new Map(rows.map((row) => [String(row._id), row]));
        const used = new Set<number>();
        const sequence = await counters.findOne({ _id: project });
        let last = sequence?.last ?? 0;
        if (sequence && !validNumber(sequence.last))
            failures.push('Invalid version sequence for ' + project);
        const missing: Document[] = [];
        for (const row of rows) {
            if (
                !Array.isArray(row.snapshots) ||
                row.snapshots.some((s: Link) => !s?.commitId || !s.stageId) ||
                new Set(row.snapshots.map((s: Link) => s.stageId)).size !== row.snapshots.length
            ) {
                failures.push('Invalid version formats on ' + String(row._id));
                continue;
            }
            if (row.number === undefined) {
                if (row._version === 2 && row.pendingNumber !== true)
                    failures.push('Missing permanent version number on ' + String(row._id));
                else missing.push(row);
                continue;
            }
            if (!validNumber(row.number) || used.has(row.number))
                failures.push('Invalid or duplicate project version on ' + String(row._id));
            used.add(row.number);
            if (row.number > last)
                failures.push('Missing or stale version sequence for ' + project);
            if (
                row.configuration !== null &&
                (!Number.isSafeInteger(row.configuration?.version) ||
                    row.configuration.version < 0 ||
                    !workspaceSettings.safeParse(row.configuration.value).success)
            )
                failures.push('Invalid version settings on ' + String(row._id));
            if (
                row.parents !== null &&
                (!Array.isArray(row.parents) ||
                    new Set(row.parents).size !== row.parents.length ||
                    row.parents.some((id: string) => !ids.has(id) || id === String(row._id)))
            )
                failures.push('Invalid version ancestry on ' + String(row._id));
        }
        if (failures.length) continue;
        if (!missing.length) {
            if (hasVersionCycle(rows)) failures.push('Circular version ancestry for ' + project);
            continue;
        }
        pending += missing.length;

        const snapshots = new Map<string, Snapshot>();
        const labels = new Map<string, number>();
        const counts = new Map<string, number>();
        const cursor = db
            .collection('commits')
            .find(
                {
                    projectId: new ObjectId(project),
                    isMutableHead: { $ne: true },
                    isAutoSave: { $ne: true }
                },
                {
                    projection: {
                        projectId: 1,
                        stageId: 1,
                        parentId: 1,
                        mergeParentId: 1,
                        versionId: 1,
                        createdAt: 1
                    }
                }
            )
            .sort({ createdAt: 1, _id: 1 });
        for await (const row of cursor) {
            snapshots.set(String(row._id), row as unknown as Snapshot);
            const n = (counts.get(row.stageId) ?? 0) + 1;
            labels.set(String(row._id), n);
            counts.set(row.stageId, n);
        }
        for (const row of missing) row.parents = ancestry(project, row.snapshots, snapshots);
        if (hasVersionCycle(rows)) {
            failures.push('Circular version ancestry for ' + project);
            continue;
        }
        if (!apply) continue;
        // Reserve the range first. A restart can leave gaps but can never reuse a number.
        const next = last + missing.length;
        if (!validNumber(next)) throw Error('Project version range exhausted');
        await counters.updateOne(
            { _id: project },
            { $max: { last: next } },
            { upsert: true, writeConcern: { w: 'majority' } }
        );
        for (const row of missing) {
            const legacyNumbers = row.snapshots.flatMap((s: Link) =>
                labels.has(s.commitId)
                    ? [{ stageId: s.stageId, number: labels.get(s.commitId) }]
                    : []
            );
            const parents = row.parents;
            const result = await versions.updateOne(
                { _id: row._id, number: { $exists: false } },
                {
                    $set: { number: ++last, configuration: null, legacyNumbers, parents },
                    $unset: { pendingNumber: 1 }
                },
                { writeConcern: { w: 'majority' } }
            );
            if (!result.matchedCount) throw Error('Version changed during migration');
        }
    }
    return { failures, pending };
}

/** Peel leaves iteratively so deep histories cannot exhaust the call stack. */
function hasVersionCycle(rows: Document[]) {
    const graph = new Map<string, string[]>(
        rows.map((row) => [String(row._id), row.parents ?? []])
    );
    const degree = new Map<string, number>();
    for (const parents of graph.values())
        for (const id of parents) degree.set(id, (degree.get(id) ?? 0) + 1);
    const leaves = [...graph.keys()].filter((id) => !degree.has(id));
    for (const id of leaves) {
        for (const parent of graph.get(id) ?? []) {
            const next = (degree.get(parent) ?? 0) - 1;
            degree.set(parent, next);
            if (next === 0 && graph.has(parent)) leaves.push(parent);
        }
    }
    return leaves.length !== graph.size;
}
