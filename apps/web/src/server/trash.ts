import { operationsCollections, retentionCollections } from '@repo/db/project-library';
import { ObjectId, type Db } from 'mongodb';

import type { ObjectStore } from '../lib/assetStorage';
import { inspectRetirement, retireUpload } from './assetRetention';

type Location = { directory: string; dataDir?: string; store: ObjectStore | null };

/** How many removed files the Trash page lists at once, newest first. */
export const TRASH_PAGE = 200;

/** Removed project media: soft-deleted, not shared or hidden (PLT-62, AUT-61). */
const inTrash = { deletedAt: { $gt: 0 }, public: { $ne: true }, hidden: { $ne: true } };

export type TrashItem = {
    id: string;
    name: string;
    projectId: string;
    projectName: string | null;
    size: number | null;
    deletedAt: number;
    deletedBy: string | null;
};

const audit = (
    db: Db,
    action: string,
    actor: string,
    fields: { projectId?: string; resourceId?: string; changes?: Record<string, number> }
) =>
    operationsCollections(db).audits.insertOne({
        _id: new ObjectId(),
        action,
        actorId: actor,
        projectId: fields.projectId ? new ObjectId(fields.projectId) : null,
        resourceType: fields.resourceId ? 'asset' : 'trash',
        resourceId: fields.resourceId ?? null,
        ...(fields.changes ? { changes: fields.changes } : {}),
        createdAt: Date.now(),
        outcome: 'success'
    });

export async function trashList(db: Db): Promise<{ count: number; items: TrashItem[] }> {
    const rows = retentionCollections(db);
    const [count, assets] = await Promise.all([
        rows.assets.countDocuments(inTrash),
        rows.assets
            .find(inTrash, {
                projection: { name: 1, projectId: 1, size: 1, deletedAt: 1, deletedBy: 1 }
            })
            .sort({ deletedAt: -1, _id: -1 })
            .limit(TRASH_PAGE)
            .toArray()
    ]);
    const ids = [...new Set(assets.map((a) => String(a.projectId)))].filter((id) =>
        ObjectId.isValid(id)
    );
    const projects = await rows.projects
        .find({ _id: { $in: ids.map((id) => new ObjectId(id)) } }, { projection: { name: 1 } })
        .toArray();
    const names = new Map(projects.map((p) => [String(p._id), String(p.name ?? '')]));
    return {
        count,
        items: assets.map((a) => ({
            id: String(a._id),
            name: String(a.name ?? ''),
            projectId: String(a.projectId),
            projectName: names.get(String(a.projectId)) ?? null,
            size: typeof a.size === 'number' ? a.size : null,
            deletedAt: Number(a.deletedAt),
            deletedBy: typeof a.deletedBy === 'string' ? a.deletedBy : null
        }))
    };
}

/** The project a removed file belongs to, for the caller's permission check; null if not in Trash. */
export async function trashedProject(db: Db, id: string) {
    if (!ObjectId.isValid(id)) return null;
    const asset = await retentionCollections(db).assets.findOne(
        { _id: new ObjectId(id), ...inTrash },
        { projection: { projectId: 1 } }
    );
    return asset ? String(asset.projectId) : null;
}

/**
 * Puts a removed file back in its project's Media. A file whose permanent deletion has started
 * (a purge receipt exists) cannot come back.
 */
export async function restoreFromTrash(db: Db, id: string, actor: string) {
    const rows = retentionCollections(db);
    const _id = new ObjectId(id);
    let project = '';
    await db.client.withSession((session) =>
        session.withTransaction(
            async () => {
                if (await rows.receipts.findOne({ _id }, { session }))
                    throw Error('This file is already being deleted for good.');
                const asset = await rows.assets.findOneAndUpdate(
                    { _id, ...inTrash },
                    { $unset: { deletedAt: '', deletedBy: '' }, $set: { updatedAt: Date.now() } },
                    { session, projection: { projectId: 1 } }
                );
                if (!asset) throw Error('This file is no longer in Trash.');
                project = String(asset.projectId);
            },
            { writeConcern: { w: 'majority' } }
        )
    );
    await audit(db, 'ASSET_RESTORED', actor, { projectId: project, resourceId: id });
}

export type EmptyTrashResult = {
    deleted: number;
    /** Files still in use (by a release, a slide or other media) stay in Trash. */
    inUse: number;
    /** Files that could not be checked, such as ones that never finished processing, stay too. */
    unchecked: number;
};

/**
 * Deletes everything in Trash for good, by hand (decisions 14 and 31). `expected` is the count the
 * person confirmed; a different count means Trash changed, and nothing is deleted. Each file goes
 * through retirement's reference check: anything a release, slide, source or other record still
 * uses is kept.
 */
export async function emptyTrash(
    db: Db,
    location: Location,
    expected: number,
    actor: string
): Promise<EmptyTrashResult> {
    const rows = retentionCollections(db);
    const ids = (await rows.assets.find(inTrash, { projection: { _id: 1 } }).toArray()).map((a) =>
        String(a._id)
    );
    if (ids.length !== expected) throw Error('Trash changed. Check the list and try again.');
    const result: EmptyTrashResult = { deleted: 0, inUse: 0, unchecked: 0 };
    for (const id of ids) {
        let plan: Awaited<ReturnType<typeof inspectRetirement>>;
        try {
            plan = await inspectRetirement(db, location, id);
        } catch {
            result.unchecked++;
            continue;
        }
        if (plan.blocked.length) {
            result.inUse++;
            continue;
        }
        try {
            await retireUpload(db, location, id, plan.token, actor);
            result.deleted++;
        } catch {
            // An interrupted deletion keeps its receipt and resumes the next time.
            result.unchecked++;
        }
    }
    await audit(db, 'TRASH_EMPTIED', actor, { changes: { ...result, confirmed: expected } });
    return result;
}
