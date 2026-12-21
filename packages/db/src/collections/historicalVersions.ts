import { type Db, ObjectId } from 'mongodb';

const unpaired = { versionId: null, isMutableHead: { $ne: true }, isAutoSave: { $ne: true } };
export function unpairedSnapshot(db: Db) {
    return db.collection('commits').findOne(unpaired, { projection: { _id: 1 } });
}
export async function historyPlan(db: Db, reviewFormats: boolean) {
    const groups = await db
        .collection('commits')
        .aggregate([
            { $match: unpaired },
            { $group: { _id: '$projectId', snapshots: { $sum: 1 } } }
        ])
        .toArray();
    const projects = !reviewFormats
        ? []
        : await db
              .collection('projects')
              .find(
                  { 'stages.1': { $exists: true }, formatReview: { $exists: false } },
                  { projection: { 'stages.id': 1 } }
              )
              .toArray();
    return {
        unpaired: groups.map((row) => ({
            project: String(row._id),
            count: row.snapshots as number
        })),
        review: projects.map((row) => ({
            project: String(row._id),
            formats: row.stages.map((s: { id: string }) => s.id) as string[]
        }))
    };
}

/** Add only a back-reference and source provenance to the original. A guessed Git SHA, author,
 * or timestamp would make later restoration unsafe. Numbering follows in one resumable pass. */
export async function pairHistoricalSnapshots(
    db: Db,
    ownership: (() => Promise<void>) | undefined,
    reviewFormats: boolean
) {
    const commits = db.collection('commits');
    const releases = db.collection<{ _id: string; source: string; project: string; stage: string }>(
        'workspaceReleases'
    );
    for await (const item of commits.find(unpaired, { projection: { _id: 1 } })) {
        await ownership?.();
        await db.client.withSession((session) =>
            session.withTransaction(
                async () => {
                    const row = await commits.findOne(
                        { _id: item._id, ...unpaired },
                        {
                            session,
                            projection: {
                                stageId: 1,
                                workspaceBranch: 1,
                                projectId: 1,
                                authorEmail: 1,
                                createdAt: 1,
                                message: 1,
                                releaseNumber: 1
                            }
                        }
                    );
                    if (!row) return;
                    const projectId = String(row.projectId),
                        stageId = row.stageId,
                        commitId = String(row._id);
                    const pin = await releases.findOne({ _id: commitId }, { session });
                    if (pin && (pin.project !== projectId || pin.stage !== stageId))
                        throw Error('Historical source does not match snapshot ' + commitId);
                    const version = new ObjectId();
                    const unknown = !pin;
                    await db.collection('versions').insertOne(
                        {
                            _id: version,
                            _version: 2,
                            projectId,
                            branch: row.workspaceBranch ?? '',
                            kind: 'migrated',
                            git: false,
                            createdAt: row.createdAt ?? null,
                            authorEmail: row.authorEmail ?? null,
                            message: row.message ?? 'Historical snapshot',
                            snapshots: [{ stageId, commitId }],
                            sourceCommit: pin?.source ?? null,
                            sourceNotRecorded: unknown,
                            parents: null,
                            configuration: null,
                            pendingNumber: true,
                            build: { status: pin || row.releaseNumber ? 'passed' : 'historical' }
                        },
                        { session }
                    );
                    const linked = await commits.updateOne(
                        { _id: item._id, ...unpaired },
                        { $set: { versionId: String(version), sourceNotRecorded: unknown } },
                        { session }
                    );
                    if (!linked.matchedCount) throw Error('Snapshot changed during migration');
                },
                { writeConcern: { w: 'majority' } }
            )
        );
    }
    for (const row of (await historyPlan(db, reviewFormats)).review) {
        await db
            .collection('projects')
            .updateOne(
                { _id: new ObjectId(row.project), formatReview: { $exists: false } },
                { $set: { formatReview: { schema: 1, formats: row.formats } } },
                { writeConcern: { w: 'majority' } }
            );
    }
}
