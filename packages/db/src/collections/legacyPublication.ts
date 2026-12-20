import { ObjectId, type Db } from 'mongodb';

// Main allowed publishing an editable head. Freeze what it contains at cutover,
// without inventing historical content or changing any original audit event.
export async function freezePublication(db: Db, id: string) {
    const head = new ObjectId(id);
    const snapshot = new ObjectId();
    await db.client.withSession((session) =>
        session.withTransaction(
            async () => {
                const commits = db.collection('commits');
                const row = await commits.findOne(
                    {
                        _id: head,
                        _version: 3,
                        isMutableHead: true,
                        isAutoSave: { $ne: true },
                        workspaceBranch: null,
                        versionId: null,
                        releaseArtifact: { $exists: false },
                        releaseNumber: { $exists: false }
                    },
                    { session }
                );
                if (!row) throw Error('Published working copy changed: ' + id);
                const {
                    projectId,
                    stageId,
                    content,
                    createdAt,
                    parentId,
                    authorEmail,
                    message,
                    mergeParentId
                } = row;
                await commits.insertOne(
                    {
                        _id: snapshot,
                        _version: 3,
                        projectId,
                        stageId,
                        content,
                        createdAt,
                        parentId: parentId ?? null,
                        ...(mergeParentId ? { mergeParentId } : {}),
                        authorEmail: authorEmail ?? null,
                        message: message || 'Published before upgrade',
                        isMutableHead: false,
                        isAutoSave: false,
                        legacyPublishedFrom: id
                    },
                    { session }
                );
                const project = await db.collection('projects').updateOne(
                    {
                        _id: projectId,
                        stages: {
                            $elemMatch: { id: stageId, publishedCommitId: { $in: [head, id] } }
                        }
                    },
                    { $set: { 'stages.$.publishedCommitId': snapshot } },
                    { session }
                );
                const walls = await db.collection('walls').updateMany(
                    {
                        boundProjectId: { $in: [projectId, String(projectId)] },
                        boundCommitId: { $in: [id, head] },
                        boundSource: { $in: ['gallery', 'signage'] }
                    },
                    { $set: { boundCommitId: String(snapshot) } },
                    { session }
                );
                if (!project.matchedCount && !walls.matchedCount)
                    throw Error('Publication changed: ' + id);
                // Preserve the editor's stable ID and give its next save the frozen parent.
                await commits.updateOne(
                    { _id: head },
                    { $set: { parentId: snapshot }, $unset: { mergeParentId: '' } },
                    { session }
                );
            },
            { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }
        )
    );
    return String(snapshot);
}
