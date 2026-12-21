import { isDeepStrictEqual } from 'node:util';

import { type Db, ObjectId } from 'mongodb';

const day = 86400_000;
type Automatic = {
    _id: string;
    origin: { at: number; automatic: true; via: 'studio' };
    lastVisit?: number;
    version: number;
    commit: string;
    gitHidden?: boolean;
    dirty: boolean;
    idleArchive?: number;
};
const refs = (db: Db) => db.collection<Automatic>('workspaceHeads');

/** A daily, conservative sweep. A renamed, restored, pushed or otherwise advanced ref is never a candidate. */
export async function archiveIdle(
    db: Db,
    now: number,
    notify: (project: string, branch: string) => void
) {
    const cutoff = now - 30 * day;
    const filter = {
        'origin.automatic': true,
        'origin.via': 'studio',
        'origin.at': { $lt: cutoff },
        $or: [{ lastVisit: { $exists: false } }, { lastVisit: { $lt: cutoff } }],
        version: 1,
        dirty: false,
        gitHidden: { $ne: true }
    };
    for await (const candidate of refs(db).find(filter, { projection: { _id: 1 } })) {
        const key = candidate._id;
        if (!/^[a-f0-9]{24}:[a-f0-9]{32}$/.test(key)) continue;
        const [project, branch] = key.split(':') as [string, string];
        const projectId = new ObjectId(project);
        const archived = await db.client.withSession((session) =>
            session.withTransaction(
                async () => {
                    const head = await refs(db).findOne({ _id: key, ...filter }, { session });
                    if (!head || !Number.isFinite(head.origin.at)) return false;
                    const exists = { session, projection: { _id: 1 } };
                    if (
                        (await db
                            .collection('versions')
                            .findOne({ projectId: project, branch }, exists)) ||
                        (await db
                            .collection('workspaceMergeReviews')
                            .findOne({ project, branch, state: 'open' }, exists)) ||
                        (await db
                            .collection('workspaceReleases')
                            .findOne({ project, branch }, exists)) ||
                        (await db
                            .collection<{ _id: string; expires: Date }>('workspacePreviewSessions')
                            .findOne({ _id: key, expires: { $gt: new Date(now) } }, exists)) ||
                        (await db.collection('config').findOne(
                            {
                                scope: 'workspace',
                                projectId: key,
                                $or: [
                                    { updatedBy: { $ne: 'presentation-fork' } },
                                    { version: { $ne: 1 } }
                                ]
                            },
                            exists
                        ))
                    )
                        return false;
                    const commits = db.collection('commits');
                    const linked = { projectId, workspaceBranch: branch };
                    if (await commits.findOne({ ...linked, isMutableHead: { $ne: true } }, exists))
                        return false;
                    const draftIds: ObjectId[] = [];
                    for await (const copy of commits.find(linked, { session })) {
                        // Treat even an unpaired canvas checkpoint or an empty new format as an edit.
                        if (
                            copy.contentRevision ||
                            copy.canvasHistory ||
                            copy.canvasIndex ||
                            copy.canvasCheckpoints?.length ||
                            copy.updatedAt >= cutoff ||
                            !copy.parentId ||
                            !ObjectId.isValid(copy.parentId)
                        )
                            return false;
                        const start = await commits.findOne(
                            {
                                _id: new ObjectId(copy.parentId),
                                projectId,
                                stageId: copy.stageId,
                                isMutableHead: { $ne: true },
                                isAutoSave: { $ne: true }
                            },
                            { session }
                        );
                        if (!start || !isDeepStrictEqual(start.content, copy.content)) return false;
                        draftIds.push(copy._id);
                    }
                    if (
                        !draftIds.length ||
                        (await db.collection('walls').findOne(
                            {
                                boundProjectId: { $in: [projectId, project] },
                                boundCommitId: { $in: [...draftIds, ...draftIds.map(String)] }
                            },
                            exists
                        ))
                    )
                        return false;
                    // Branch saves, changes to settings, visits and editor writes all fence the same ref.
                    const result = await refs(db).updateOne(
                        { _id: key, ...filter },
                        { $set: { gitHidden: true, idleArchive: now }, $inc: { version: 1 } },
                        { session }
                    );
                    if (!result.matchedCount) return false;
                    await db
                        .collection<{
                            _id: string;
                            by: string;
                            version: number;
                            at: Date;
                            commit: string;
                            idleArchive: boolean;
                        }>('workspaceActivity')
                        .insertOne(
                            {
                                _id: key + '/0000000000000002',
                                by: 'Studio',
                                version: 2,
                                commit: head.commit,
                                at: new Date(now),
                                idleArchive: true
                            },
                            { session }
                        );
                    return true;
                },
                { writeConcern: { w: 'majority' } }
            )
        );
        if (archived) notify(project, branch);
    }
}
