import { operationsCollections, retentionCollections } from '@repo/db/project-library';
import { ObjectId, type Db } from 'mongodb';

import type { ObjectStore } from '../lib/assetStorage';
import { isAdmin, isOperator } from '../lib/authz';
import { canEditIn } from '../lib/projectRole';
import { inspectRetirement, retireUpload } from './assetRetention';

type Location = { directory: string; dataDir?: string; store: ObjectStore | null };

/** How many removed files the Trash page lists at once, newest first. */
export const TRASH_PAGE = 200;

/** Removed media, from projects and shared media alike: soft-deleted, not hidden (PLT-62, AUT-61). */
const inTrash = { deletedAt: { $gt: 0 }, hidden: { $ne: true } };
/** A project's own media: shared media belongs to no project's Trash (decision 115). */
const ownMedia = { public: { $ne: true } };

export type TrashItem = {
    id: string;
    name: string;
    projectId: string;
    projectName: string | null;
    /** Shared media: only operators and administrators restore it (decision 115). */
    shared: boolean;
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

/** Who asks: their account role and email, as the session gives them. */
export type Person = Parameters<typeof canEditIn>[1] & { email: string };

const staff = (person: Person) => isOperator(person.role) || isAdmin(person.role);

/** A project's owners and editors (and administrators) manage its Trash, as they edit it. */
async function editsProject(db: Db, person: Person, projectId: string) {
    if (!ObjectId.isValid(projectId)) return false;
    const project = await retentionCollections(db).projects.findOne(
        { _id: new ObjectId(projectId) },
        { projection: { collaborators: 1 } }
    );
    return !!project && canEditIn({ collaborators: project.collaborators ?? [] }, person);
}

const ofProject = (projectId: string) => ({
    projectId: {
        $in: [projectId, ...(ObjectId.isValid(projectId) ? [new ObjectId(projectId)] : [])]
    }
});

/** How many files wait in every project's Trash, and since when, for Needs attention (OPS-13). */
export async function trashSummary(db: Db) {
    const assets = retentionCollections(db).assets;
    const [count, oldest] = await Promise.all([
        assets.countDocuments(inTrash),
        assets.findOne(inTrash, { projection: { deletedAt: 1 }, sort: { deletedAt: 1 } })
    ]);
    return { count, since: oldest ? Number(oldest.deletedAt) : null };
}

/** Every project's Trash, for Operations; or one project's, given its ID. */
export async function trashList(
    db: Db,
    projectId?: string
): Promise<{ count: number; items: TrashItem[] }> {
    const rows = retentionCollections(db);
    const filter = projectId ? { ...inTrash, ...ownMedia, ...ofProject(projectId) } : inTrash;
    const [count, assets] = await Promise.all([
        rows.assets.countDocuments(filter),
        rows.assets
            .find(filter, {
                projection: {
                    name: 1,
                    projectId: 1,
                    public: 1,
                    size: 1,
                    deletedAt: 1,
                    deletedBy: 1
                }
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
            shared: a.public === true,
            size: typeof a.size === 'number' ? a.size : null,
            deletedAt: Number(a.deletedAt),
            deletedBy: typeof a.deletedBy === 'string' ? a.deletedBy : null
        }))
    };
}

/** A project's Trash, in the project's Media: its owners and editors only (decision on D12). */
export async function projectTrash(db: Db, person: Person, projectId: string) {
    if (!(await editsProject(db, person, projectId)))
        throw Error('Only this project’s owners and editors can see its Trash.');
    return trashList(db, projectId);
}

/**
 * Puts a removed file back where it was: a project's file in its Media, for the project's owners and
 * editors or operators and administrators; shared media in shared media, for operators and
 * administrators only (decision 115). A file whose permanent deletion has started (a purge receipt
 * exists) cannot come back.
 */
export async function restoreFromTrash(db: Db, id: string, person: Person) {
    const rows = retentionCollections(db);
    if (!ObjectId.isValid(id)) throw Error('This file is no longer in Trash.');
    const _id = new ObjectId(id);
    const trashed = await rows.assets.findOne(
        { _id, ...inTrash },
        { projection: { projectId: 1, public: 1 } }
    );
    if (!trashed) throw Error('This file is no longer in Trash.');
    if (trashed.public === true) {
        if (!staff(person))
            throw Error('Only an operator or administrator can restore shared media.');
    } else if (!staff(person) && !(await editsProject(db, person, String(trashed.projectId))))
        throw Error('Only this project’s owners and editors can restore it.');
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
    await audit(db, 'ASSET_RESTORED', person.email, { projectId: project, resourceId: id });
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
