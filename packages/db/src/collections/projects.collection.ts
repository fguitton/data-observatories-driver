import '@tanstack/react-start/server-only';
import type { ClientSession, Db } from 'mongodb';
import { ObjectId as OID } from 'mongodb';
import type { Document } from 'mongodb';

import type { ProjectDocument, ProjectStage } from '../documents';
import { type MigrationMap, type PublicDoc, toEpoch, BaseCollection, schemaRange } from './_base';
import { migrateProjectV1ToV2 } from './stageMigrations';

type ProjectInsertData = Omit<
    ProjectDocument,
    '_id' | 'id' | 'createdAt' | 'updatedAt' | '_version'
>;

function stageToRaw(stage: ProjectStage): Record<string, unknown> {
    return {
        ...stage,
        headCommitId: stage.headCommitId ? new OID(stage.headCommitId) : null,
        publishedCommitId: stage.publishedCommitId ? new OID(stage.publishedCommitId) : null
    };
}

// Shared by preflight and write filters. Archived formats stay in stages and
// remain valid evidence of the original migration.
export const supportedFormatReview = {
    $and: [
        {
            $jsonSchema: {
                properties: {
                    formatReview: {
                        bsonType: 'object',
                        required: ['schema', 'formats'],
                        dependencies: { by: ['at'], at: ['by'] },
                        properties: {
                            schema: { enum: [1] },
                            formats: {
                                bsonType: 'array',
                                minItems: 1,
                                uniqueItems: true,
                                items: { bsonType: 'string', pattern: '\\S' }
                            },
                            by: { bsonType: 'string', pattern: '\\S' },
                            at: {
                                bsonType: ['int', 'long', 'double'],
                                minimum: 1,
                                maximum: Number.MAX_SAFE_INTEGER,
                                multipleOf: 1
                            }
                        }
                    }
                }
            }
        },
        {
            $expr: {
                $setIsSubset: [
                    { $cond: [{ $isArray: '$formatReview.formats' }, '$formatReview.formats', []] },
                    { $cond: [{ $isArray: '$stages.id' }, '$stages.id', []] }
                ]
            }
        }
    ]
};
export class ProjectsCollection extends BaseCollection<ProjectDocument> {
    async patchMetadata(id: string, changes: Document, expected: Document) {
        const filter: Document = await this.currentId(id);
        for (const key of Object.keys(changes)) {
            if (!Object.hasOwn(expected, key)) throw Error('Missing prior project value');
            filter[key] = { $eq: expected[key] };
        }
        const result = await this.raw.updateOne(filter, {
            $set: { ...changes, updatedAt: Date.now(), _version: this.currentVersion }
        });
        return result.matchedCount === 1;
    }
    async confirmFormats(id: string, formats: string[], owner: string, session: ClientSession) {
        if (!owner.trim()) return false;
        const result = await this.raw.updateOne(
            {
                _id: new OID(id),
                ...this.supportedSchema,
                collaborators: { $elemMatch: { role: 'owner', email: owner } },
                'formatReview.schema': 1,
                'formatReview.formats': formats,
                'formatReview.by': { $exists: false }
            },
            { $set: { 'formatReview.by': owner, 'formatReview.at': Date.now() } },
            { session }
        );
        return result.matchedCount === 1;
    }
    readonly collectionName = 'projects';
    readonly currentVersion = 3;
    protected get supportedSchema() {
        return {
            $and: [
                ...super.supportedSchema.$and,
                schemaRange('workspaceVersion', 1, 1),
                supportedFormatReview
            ]
        };
    }

    protected readonly migrations: MigrationMap = {
        0: (doc) => ({
            ...doc,
            createdAt: toEpoch(doc.createdAt ?? Date.now()),
            updatedAt: toEpoch(doc.updatedAt ?? Date.now()),
            ...(doc.deletedAt != null ? { deletedAt: toEpoch(doc.deletedAt) } : {})
        }),
        1: migrateProjectV1ToV2,
        2: (doc) => ({ workspaceVersion: 1, ...doc })
    };

    protected repair(doc: Document): Document {
        if (doc.workspaceVersion === undefined) return { ...doc, workspaceVersion: 1 };
        if (doc.workspaceVersion !== 1) throw Error('Unsupported project workspace version');
        return doc;
    }

    constructor(db: Db) {
        super(db.collection('projects'));
    }

    protected fromDB(doc: Document): ProjectDocument {
        const base = super.fromDB(doc) as unknown as ProjectDocument;
        Reflect.deleteProperty(base, 'workspaceTaskFence');
        return {
            ...base,
            stages: base.stages.map((stage) => ({
                ...stage,
                headCommitId: stage.headCommitId ? String(stage.headCommitId) : null,
                publishedCommitId: stage.publishedCommitId ? String(stage.publishedCommitId) : null
            }))
        };
    }

    protected toRaw(data: ProjectInsertData): Record<string, unknown> {
        return {
            ...data,
            workspaceVersion: 1,
            stages: data.stages.map(stageToRaw)
        };
    }

    /**
     * Projects the person owns, by the collaborators alone (as `projectRoleOf`): signage loops take
     * slides only from these (decision 4).
     */
    async findOwnedByUser(userEmail: string): Promise<PublicDoc<ProjectDocument>[]> {
        return this.find(
            {
                deletedAt: { $exists: false },
                collaborators: { $elemMatch: { email: userEmail, role: 'owner' } }
            },
            { sort: { name: 1 } }
        );
    }

    async findPublished(): Promise<PublicDoc<ProjectDocument>[]> {
        const projects = await this.find({
            deletedAt: { $exists: false },
            visibility: 'public',
            $or: [
                { 'stages.publishedCommitId': { $ne: null } },
                { publishedCommitId: { $ne: null } }
            ]
        });
        return projects.filter((project) => {
            const stage = project.stages.find(({ id }) => id === project.defaultStageId);
            return Boolean(stage?.publishedCommitId);
        });
    }

    /**
     * Fetch only the `tags` field for all projects visible to a user.
     * Used to compute the full tag vocabulary without loading whole project documents.
     */
    async findTagsByUser(userEmail: string): Promise<(string[] | null | undefined)[]> {
        const projects = await this.raw
            .find<{ tags?: string[] | null }>(
                { 'collaborators.email': userEmail },
                { projection: { tags: 1 } }
            )
            .toArray();
        return projects.map((project) => project.tags);
    }

    /**
     * Fetch the default stage's published commit for all published projects.
     */
    async findPublishedCommitRefs(): Promise<
        { projectId: string; publishedCommitId: string | null }[]
    > {
        const projects = await this.findPublished();
        return projects.map((project) => {
            const stage = project.stages.find(({ id }) => id === project.defaultStageId);
            return {
                projectId: project.id,
                publishedCommitId: stage?.publishedCommitId ?? null
            };
        });
    }

    /** Read the pointer and replace it in one transaction so Mongo retries competing opens. */
    async stageForEdit(session: ClientSession, projectId: string, stageId: string) {
        const row = await this.raw.findOne(
            { ...(await this.currentId(projectId, session)), deletedAt: null },
            { session, projection: { stages: 1 } }
        );
        const stage = row?.stages.find((s: Document) => s.id === stageId);
        if (!stage || stage.archivedAt) throw Error('This format is no longer available.');
        return stage as ProjectStage;
    }

    async setStageHeadCommit(
        projectId: string,
        stageId: string,
        commitId: string,
        session?: ClientSession
    ): Promise<void> {
        await this.raw.updateOne(
            { ...(await this.currentId(projectId, session)), 'stages.id': stageId },
            {
                $set: {
                    'stages.$[stage].headCommitId': new OID(commitId),
                    updatedAt: Date.now(),
                    _version: this.currentVersion
                }
            },
            { session, arrayFilters: [{ 'stage.id': stageId }] }
        );
    }

    // Serialize task writes and Gallery launches with publication and archive changes.
    async taskStage(
        project: string,
        stage: string,
        commit: string,
        bound: boolean,
        session?: import('mongodb').ClientSession,
        requireDefault = false
    ) {
        const filter = {
            ...this.supportedSchema,
            ...(requireDefault ? { defaultStageId: stage } : {}),
            _id: new OID(project),
            deletedAt: null,
            stages: {
                $elemMatch: {
                    id: stage,
                    archivedAt: null,
                    ...(bound ? {} : { publishedCommitId: { $in: [new OID(commit), commit] } })
                }
            }
        };
        if (!session) return !!(await this.raw.findOne(filter, { projection: { _id: 1 } }));
        return !!(
            await this.raw.updateOne(
                filter,
                { $set: { workspaceTaskFence: new OID() } },
                { session }
            )
        ).matchedCount;
    }
    /** Set (or clear) a stage's published commit pointer. */
    async setStagePublishedCommit(
        projectId: string,
        stageId: string,
        commitId: string | null,
        expected?: string | null,
        expectedPrimary?: boolean,
        session?: ClientSession
    ): Promise<void> {
        const result = await this.raw.updateOne(
            {
                ...(await this.currentId(projectId, session)),
                deletedAt: null,
                ...(expectedPrimary === undefined
                    ? {}
                    : { defaultStageId: expectedPrimary ? stageId : { $ne: stageId } }),
                stages: {
                    $elemMatch: {
                        id: stageId,
                        archivedAt: null,
                        ...(expected !== undefined
                            ? {
                                  publishedCommitId: expected
                                      ? { $in: [new OID(expected), expected] }
                                      : null
                              }
                            : {})
                    }
                }
            },
            {
                $set: {
                    'stages.$[stage].publishedCommitId': commitId ? new OID(commitId) : null,
                    updatedAt: Date.now(),
                    _version: this.currentVersion
                }
            },
            session
                ? { session, arrayFilters: [{ 'stage.id': stageId }] }
                : { writeConcern: { w: 'majority' }, arrayFilters: [{ 'stage.id': stageId }] }
        );
        if (!result.matchedCount) {
            // Never let a concurrent winner record the same transition a second time.
            if (session) throw Error('The published revision changed. Reload before publishing.');
            const latest = await this.findById(projectId);
            if (
                latest?.stages.some(
                    (s) =>
                        s.id === stageId &&
                        !s.archivedAt &&
                        (s.publishedCommitId ?? null) === commitId
                )
            )
                return;
            throw Error('The published revision changed. Reload before publishing.');
        }
    }

    async replaceStages(
        projectId: string,
        stages: ProjectStage[],
        defaultStageId: string,
        expected: Pick<ProjectDocument, 'stages' | 'defaultStageId'>
    ): Promise<PublicDoc<ProjectDocument> | null> {
        // Compare the exact stored snapshot in the write, including publication and head pointers.
        const filter = await this.currentId(projectId);
        const raw = await this.raw.findOne({ ...filter, deletedAt: null });
        if (!raw) return null;
        const current = this.fromDB({ ...raw });
        if (current.formatReview?.formats.some((id) => !stages.some((stage) => stage.id === id)))
            throw Error('Archive reviewed formats instead of removing them.');
        if (
            current.defaultStageId !== expected.defaultStageId ||
            JSON.stringify(current.stages) !== JSON.stringify(expected.stages)
        )
            throw Error('Stages changed. Refresh before saving.');
        const result = await this.raw.findOneAndUpdate(
            {
                ...filter,
                deletedAt: null,
                stages: raw.stages,
                defaultStageId: raw.defaultStageId
            },
            {
                $set: {
                    stages: stages.map(stageToRaw),
                    defaultStageId,
                    updatedAt: Date.now(),
                    _version: this.currentVersion
                }
            },
            { returnDocument: 'after' }
        );
        return result ? this.expose(this.fromDB(result)) : null;
    }
}
