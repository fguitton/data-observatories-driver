import '@tanstack/react-start/server-only';
import type { ClientSession, Collection, Db, Document, FindOptions, ObjectId } from 'mongodb';
import { ObjectId as OID } from 'mongodb';

import type { CommitDocument } from '../documents';
import { requireInstallation } from '../installation';
import { type MigrationMap, type PublicDoc, toEpoch, BaseCollection, schemaRange } from './_base';
import { ProjectsCollection } from './projects.collection';
import { appendPublication, publicationLog, type PublicationChange } from './publications';
import { moveCommitBackgrounds, projectSlides } from './slideBackgrounds';
import { migrateCommitV2ToV3 } from './stageMigrations';

export type CanvasCheckpoint = { slideId: string; fingerprint: string; update: string };
type CommitInsertData = Omit<CommitDocument, '_id' | 'id' | 'createdAt' | 'updatedAt' | '_version'>;

export const RELEASE_SEQUENCES = 'releaseSequences';
export type ReleaseSequence = { _id: string; last: number };
export const releaseSequenceKey = (projectId: string, stageId: string) => projectId + ':' + stageId;
export const SAVED_VERSIONS_ONLY = 'Only saved versions are published. Save a version first (⌘S).';

export class SlideRevisionConflict extends Error {
    constructor() {
        super('Working copy changed during save. Retry the save.');
    }
}

export const commitSchema = 3;
export function supportedCommit() {
    return {
        $and: [
            schemaRange('_version', commitSchema),
            schemaRange('content.slideSchema', 2, 1),
            { $nor: [{ 'content.slideSchema': 2, 'content.slides.layers.type': 'background' }] }
        ]
    };
}
export class CommitsCollection extends BaseCollection<CommitDocument> {
    readonly collectionName = 'commits';
    readonly currentVersion = commitSchema;
    protected get supportedSchema() {
        return supportedCommit();
    }

    protected readonly migrations: MigrationMap = {
        0: (doc) => ({
            ...doc,
            createdAt: toEpoch(doc.createdAt ?? Date.now()),
            ...(doc.updatedAt != null ? { updatedAt: toEpoch(doc.updatedAt) } : {})
        }),
        1: (doc) => doc,
        2: migrateCommitV2ToV3
    };

    protected repair(doc: Document) {
        return migrateCommitV2ToV3(doc);
    }

    /** One release counter per format, keyed `project:stage` (decisions 41 and 92). */
    private readonly releaseSequences: Collection<ReleaseSequence>;

    constructor(private readonly database: Db) {
        super(database.collection('commits'));
        this.releaseSequences = database.collection<ReleaseSequence>(RELEASE_SEQUENCES);
    }

    /**
     * Publish a saved version and give it its release number in one transaction (decision 92).
     * `publish` makes the conditional stage write with the session; if it throws, nothing is
     * numbered and the format's counter is untouched. Numbers come from the counter by an atomic
     * increment inside the transaction, so concurrent publishes serialise on it: numbers follow
     * publish order and are never shared or reused. Publishing the version again keeps its number.
     * A working copy or an autosave is refused: only saved versions are published (decision 91).
     */
    publicationHistory(project: string, format: string, before?: number) {
        return publicationLog(this.database, project, format, before).limit(50).toArray();
    }

    async withdrawRelease(
        change: PublicationChange,
        write: (session: ClientSession) => Promise<void>
    ) {
        return this.database.client.withSession((session) =>
            session.withTransaction(
                async () => {
                    await requireInstallation(this.database, session);
                    await write(session);
                    await appendPublication(this.database, session, change, null, null, false);
                },
                { writeConcern: { w: 'majority' }, readConcern: { level: 'snapshot' } }
            )
        );
    }

    async publishRelease(
        id: string,
        publish: (session: ClientSession) => Promise<void>,
        change?: PublicationChange
    ): Promise<number> {
        const saved = {
            ...this.supportedSchema,
            _id: new OID(id),
            isMutableHead: { $ne: true },
            isAutoSave: { $ne: true }
        };
        return this.database.client.withSession((session) =>
            session.withTransaction(
                async () => {
                    await requireInstallation(this.database, session);
                    const row = await this.raw.findOne<{
                        projectId: ObjectId;
                        stageId: string;
                        releaseNumber?: number;
                    }>(saved, {
                        projection: { projectId: 1, stageId: 1, releaseNumber: 1 },
                        session
                    });
                    if (!row) throw Error(SAVED_VERSIONS_ONLY);
                    if (
                        change &&
                        (change.project !== String(row.projectId) || change.format !== row.stageId)
                    )
                        throw Error('The release belongs to another format.');
                    if (row.releaseNumber !== undefined) {
                        if (!Number.isSafeInteger(row.releaseNumber) || row.releaseNumber < 1)
                            throw Error('Invalid release number. Check the restored database.');
                        await publish(session);
                        if (change)
                            await appendPublication(
                                this.database,
                                session,
                                change,
                                id,
                                row.releaseNumber,
                                true
                            );
                        return row.releaseNumber;
                    }
                    const counter = await this.releaseSequences.findOneAndUpdate(
                        { _id: releaseSequenceKey(String(row.projectId), row.stageId) },
                        { $inc: { last: 1 } },
                        { upsert: true, returnDocument: 'after', session }
                    );
                    const next = counter!.last;
                    if (
                        !Number.isSafeInteger(next) ||
                        next < 1 ||
                        (await this.raw.findOne(
                            {
                                projectId: row.projectId,
                                stageId: row.stageId,
                                releaseNumber: { $gte: next }
                            },
                            { session, projection: { _id: 1 } }
                        ))
                    )
                        throw Error(
                            'Missing or stale release counter. Check the restored database.'
                        );
                    await publish(session);
                    if (change)
                        await appendPublication(this.database, session, change, id, next, false);
                    await this.raw.updateOne(
                        { ...saved, releaseNumber: { $exists: false } },
                        { $set: { releaseNumber: next } },
                        { session }
                    );
                    return next;
                },
                { writeConcern: { w: 'majority' }, readConcern: { level: 'snapshot' } }
            )
        );
    }

    protected fromDB(doc: Document): CommitDocument {
        const base = super.fromDB(projectSlides(doc)) as unknown as CommitDocument & {
            projectId: unknown;
            parentId: unknown;
            mergeParentId?: unknown;
            authorEmail: unknown;
        };
        const rawAuthorEmail =
            typeof base.authorEmail === 'string' && base.authorEmail.trim().length > 0
                ? base.authorEmail.trim()
                : null;
        // Canvas bytes are private to mutable-head persistence. Never expose to clients or forks.
        Reflect.deleteProperty(base, 'canvasCheckpoints');
        if (!base.workspaceBranch) Reflect.deleteProperty(base, 'workspaceBranch');
        Reflect.deleteProperty(base, 'releaseArtifact');
        Reflect.deleteProperty(base, 'canvasIndex');
        Reflect.deleteProperty(base, 'canvasHistory');
        Reflect.deleteProperty(base, 'mergeFence');
        return {
            ...base,
            projectId: String(base.projectId),
            parentId: base.parentId ? String(base.parentId) : null,
            ...(base.mergeParentId ? { mergeParentId: String(base.mergeParentId) } : {}),
            authorEmail: rawAuthorEmail
        };
    }

    protected toRaw(data: CommitInsertData): Record<string, unknown> {
        const authorEmail =
            typeof data.authorEmail === 'string'
                ? data.authorEmail.trim()
                : (data.authorEmail ?? null);
        return {
            ...data,
            content: { ...projectSlides(data).content, slideSchema: 2 },
            projectId: new OID(data.projectId),
            parentId: data.parentId ? new OID(data.parentId) : null,
            ...(data.mergeParentId ? { mergeParentId: new OID(data.mergeParentId) } : {}),
            authorEmail: authorEmail && authorEmail.length > 0 ? authorEmail : null
        };
    }

    // Public playback needs only media-bearing fields from an immutable snapshot.
    async publishedMedia(project: string, commit: string, stage: string) {
        if (!OID.isValid(project) || !OID.isValid(commit)) return null;
        const row = await this.raw.findOne(
            {
                _id: new OID(commit),
                projectId: new OID(project),
                isMutableHead: { $ne: true }
            },
            {
                projection: {
                    stageId: 1,
                    'content.slides.layers.type': 1,
                    'content.slides.layers.url': 1,
                    'content.slides.layers.stillImage': 1,
                    'content.slides.layers.deepZoom.assetId': 1,
                    'content.slides.layers.deepZoom.previewUrl': 1
                }
            }
        );
        // Legacy snapshots use the same default as migrateCommitV2ToV3.
        if (!row || (row.stageId ?? 'main') !== stage) return null;
        return row.content?.slides ?? null;
    }

    // Read only publication seals. Full revisions can include large canvas histories.
    async releaseSeals(project: string, commits: string[]) {
        const ids = commits.filter((id) => OID.isValid(id)).map((id) => new OID(id));
        if (!ids.length) return new Map<string, string | null>();
        const rows = await this.raw
            .find<{ _id: ObjectId; releaseArtifact?: string }>(
                { projectId: new OID(project), _id: { $in: ids } },
                { projection: { releaseArtifact: 1 } }
            )
            .toArray();
        return new Map(rows.map((row) => [row._id.toHexString(), row.releaseArtifact ?? null]));
    }

    // Called on each live program and asset request. Never read the canvas checkpoints here.
    async liveSource(project: string, commit: string) {
        if (!OID.isValid(commit) || !OID.isValid(project)) return null;
        const doc = await this.raw.findOne<{ workspaceBranch?: string }>(
            { _id: new OID(commit), projectId: new OID(project), isMutableHead: true },
            { projection: { workspaceBranch: 1 } }
        );
        return doc ? { branch: doc.workspaceBranch || undefined } : null;
    }

    async findByProject(
        projectId: string | ObjectId,
        options?: FindOptions
    ): Promise<PublicDoc<CommitDocument>[]> {
        return this.find({ projectId: new OID(projectId) }, options);
    }

    async findByProjectStage(
        projectId: string | ObjectId,
        stageId: string,
        options?: FindOptions
    ): Promise<PublicDoc<CommitDocument>[]> {
        const stageFilter =
            stageId === 'main'
                ? { $or: [{ stageId }, { stageId: { $exists: false } }] }
                : { stageId };
        return this.find({ projectId: new OID(projectId), ...stageFilter }, options);
    }

    /** A comparison traverses identifiers, never an entire presentation per generation. */
    async snapshotGraph(project: string, stage: string) {
        const rows = await this.raw
            .find(
                {
                    ...this.supportedSchema,
                    projectId: new OID(project),
                    stageId: stage,
                    isMutableHead: { $ne: true },
                    isAutoSave: { $ne: true }
                },
                { projection: { parentId: 1, mergeParentId: 1, versionId: 1 } }
            )
            .toArray();
        return rows.map((row) => ({
            id: String(row._id),
            parentId: row.parentId ? String(row.parentId) : null,
            mergeParentId: row.mergeParentId ? String(row.mergeParentId) : null,
            versionId: row.versionId as string | undefined,
            isMutableHead: false,
            isAutoSave: false
        }));
    }

    private workingCopyIndex?: Promise<string>;
    /**
     * Archives duplicate branch working copies so the unique index can be built: per project,
     * format and branch the copy its format points at is kept, else the most recently updated one.
     * The others stay as plain saved commits whose message says why, so no content is lost.
     */
    async archiveDuplicateWorkingCopies() {
        const groups = await this.raw
            .aggregate<{ _id: Document; ids: OID[] }>([
                { $match: { isMutableHead: true, workspaceBranch: { $type: 'string' } } },
                { $sort: { updatedAt: -1, createdAt: -1, _id: -1 } },
                {
                    $group: {
                        _id: {
                            projectId: '$projectId',
                            stageId: '$stageId',
                            workspaceBranch: '$workspaceBranch'
                        },
                        ids: { $push: '$_id' }
                    }
                },
                { $match: { 'ids.1': { $exists: true } } }
            ])
            .toArray();
        const archived: { id: string; kept: string }[] = [];
        for (const group of groups) {
            const project = await this.database
                .collection('projects')
                .findOne(
                    { _id: group._id.projectId },
                    { projection: { 'stages.headCommitId': 1 } }
                );
            const heads = new Set(
                ((project?.stages ?? []) as Document[]).map((stage) => String(stage.headCommitId))
            );
            const kept = group.ids.find((id) => heads.has(String(id))) ?? group.ids[0]!;
            for (const id of group.ids) {
                if (id.equals(kept)) continue;
                await this.raw.updateOne(
                    { _id: id, isMutableHead: true, ...this.supportedSchema },
                    {
                        $set: {
                            isMutableHead: false,
                            message: `Archived duplicate working copy (kept ${String(kept)})`,
                            updatedAt: Date.now()
                        }
                    }
                );
                console.warn(
                    `[Commits] Archived duplicate working copy ${String(id)} of project ` +
                        `${String(group._id.projectId)}, format ${String(group._id.stageId)}, ` +
                        `branch ${String(group._id.workspaceBranch)}; kept ${String(kept)}`
                );
                archived.push({ id: String(id), kept: String(kept) });
            }
        }
        return archived;
    }

    /**
     * Inserts a branch's working copy in a format, or returns the one already there: a unique
     * index keeps one per project, format and branch, so two gateways opening it at once cannot
     * both create one. `created` is false when another opening made it first. The index is built
     * on first use, after archiving duplicates; if it cannot be built, this opening fails (and the
     * next one tries again) rather than risk another duplicate.
     */
    async insertBranchWorkingCopy(
        data: CommitInsertData & { workspaceBranch: string },
        requireOpen = false
    ) {
        this.workingCopyIndex ??= this.archiveDuplicateWorkingCopies()
            .then(() =>
                this.raw.createIndex(
                    { projectId: 1, stageId: 1, workspaceBranch: 1 },
                    {
                        unique: true,
                        partialFilterExpression: {
                            isMutableHead: true,
                            workspaceBranch: { $type: 'string' }
                        },
                        name: 'one_working_copy_per_branch'
                    }
                )
            )
            .catch((error) => {
                this.workingCopyIndex = undefined;
                console.error('[Commits] Could not build the working-copy index', error);
                throw error;
            });
        await this.workingCopyIndex;
        try {
            // Opening a new format must serialize with archiving the experiment, even
            // if that format did not exist in the merge transaction's snapshot.
            const commit = requireOpen
                ? await this.database.client.withSession((session) =>
                      session.withTransaction(async () => {
                          const ref = await this.database
                              .collection<Document & { _id: string }>('workspaceHeads')
                              .updateOne(
                                  {
                                      _id: data.projectId + ':' + data.workspaceBranch,
                                      gitHidden: { $ne: true },
                                      'origin.pending': { $ne: true }
                                  },
                                  { $inc: { formatRevision: 1 } },
                                  { session }
                              );
                          if (!ref.matchedCount)
                              throw new Error(
                                  'This experiment is archived or no longer exists. Reload.'
                              );
                          return this.insert(data, session);
                      })
                  )
                : await this.insert(data);
            return { commit, created: true };
        } catch (error) {
            if ((error as { code?: number }).code !== 11000) throw error;
            const existing = await this.findOne({
                projectId: new OID(data.projectId),
                stageId: data.stageId,
                workspaceBranch: data.workspaceBranch,
                isMutableHead: true
            });
            if (!existing) throw error;
            return { commit: existing, created: false };
        }
    }

    async findMutableHead(
        projectId: string | ObjectId,
        stageId: string
    ): Promise<PublicDoc<CommitDocument> | null> {
        const stageFilter =
            stageId === 'main'
                ? { $or: [{ stageId }, { stageId: { $exists: false } }] }
                : { stageId };
        return this.findOne({
            projectId: new OID(projectId),
            isMutableHead: true,
            ...stageFilter
        });
    }

    // Include legacy HEADs with no revision on their first conditional write.
    private head(id: string | ObjectId, expected: number) {
        return {
            _id: new OID(id),
            isMutableHead: true,
            ...this.supportedSchema,
            ...(expected
                ? { contentRevision: expected }
                : { $or: [{ contentRevision: 0 }, { contentRevision: { $exists: false } }] })
        };
    }

    // A saved revision can be sealed as canvas-only OR paired with one immutable artifact.
    async sealRelease(
        id: string,
        artifact: string | null,
        session?: import('mongodb').ClientSession
    ) {
        const key = artifact ?? 'canvas';
        const result = await this.raw.updateOne(
            {
                ...this.supportedSchema,
                _id: new OID(id),
                isMutableHead: { $ne: true },
                isAutoSave: { $ne: true },
                $or: [{ releaseArtifact: { $exists: false } }, { releaseArtifact: key }]
            },
            { $set: { releaseArtifact: key } },
            session ? { session } : { writeConcern: { w: 'majority' } }
        );
        if (!result.matchedCount)
            throw Error('Revision already sealed for a different release. Save a new revision.');
    }
    async canvasRevisions(ids: string[]) {
        const rows = await this.raw
            .find(
                { _id: { $in: ids.map((id) => new OID(id)) }, isMutableHead: true },
                { projection: { contentRevision: 1 } }
            )
            .toArray();
        return new Map(rows.map((row) => [String(row._id), Number(row.contentRevision ?? 0)]));
    }
    // A compact motion address is assigned once per working slide, even across gateways.
    async reserveLayerAddress(commit: string, slide: string, address: number, request: string) {
        if (
            !Number.isInteger(address) ||
            address < 1 ||
            address > 65535 ||
            !request ||
            request.length > 128
        )
            return false;
        const addresses = this.database.collection<{ _id: string; request: string }>(
            'canvasAddresses'
        );
        const id = JSON.stringify([commit, slide, address]);
        try {
            const row = await addresses.findOneAndUpdate(
                { _id: id },
                { $setOnInsert: { request } },
                { upsert: true, returnDocument: 'after', writeConcern: { w: 'majority' } }
            );
            return row?.request === request;
        } catch (error) {
            if ((error as { code?: number }).code === 11000) return false;
            throw error;
        }
    }
    /** Concurrent first opens and Save version must all follow the same main pointer. */
    async ensureMainHead(
        projectId: string,
        stageId: string,
        expected: string | null,
        authorEmail: string,
        initial?: CommitDocument['content']
    ) {
        const project = new OID(projectId);
        if (
            expected &&
            (await this.raw.findOne(
                {
                    _id: new OID(expected),
                    projectId: project,
                    stageId,
                    isMutableHead: true,
                    workspaceBranch: null,
                    ...this.supportedSchema
                },
                { projection: { _id: 1 } }
            ))
        )
            return { id: expected, created: false };
        const projects = new ProjectsCollection(this.database);
        return this.database.client.withSession((session) =>
            session.withTransaction(
                async () => {
                    const stage = await projects.stageForEdit(session, projectId, stageId);
                    const id = stage.headCommitId ? String(stage.headCommitId) : null;
                    const stored = id
                        ? await this.raw.findOne(
                              { _id: new OID(id), projectId: project },
                              { session }
                          )
                        : null;
                    const head = stored ? this.fromDB(stored) : null;
                    if (id && (!head || head.stageId !== stageId || head.workspaceBranch))
                        throw new SlideRevisionConflict();
                    if (head?.isMutableHead && (id === expected || head.parentId === expected))
                        return { id: head.id, created: false };
                    const content = head?.content ?? initial;
                    if (id !== expected || !content || head?.isAutoSave || head?.isMutableHead)
                        throw new SlideRevisionConflict();
                    const next = await this.insert(
                        {
                            projectId,
                            stageId,
                            parentId: id,
                            content,
                            authorEmail,
                            message: 'HEAD',
                            isMutableHead: true,
                            isAutoSave: false
                        },
                        session
                    );
                    await projects.setStageHeadCommit(projectId, stageId, next.id, session);
                    return { id: next.id, created: true };
                },
                { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }
            )
        );
    }

    /** Validate the working set in the same Mongo snapshot as the source and saved rows. */
    async workingSetMatches(
        session: ClientSession,
        projectId: string,
        stages: readonly { id: string; headCommitId?: string | null; archivedAt?: unknown }[],
        branch: string,
        copies: readonly {
            stageId: string;
            head: string;
            revision: number;
            parentId: string | null;
        }[],
        fence = false
    ) {
        const project = await this.database
            .collection('projects')
            .findOne(
                { _id: new OID(projectId), deletedAt: null },
                { session, projection: { stages: 1 } }
            );
        if (!project) return false;
        const active = (items: typeof stages) =>
            items.filter((s) => !s.archivedAt).map((s) => [s.id, String(s.headCommitId ?? '')]);
        if (JSON.stringify(active(project.stages)) !== JSON.stringify(active(stages))) return false;
        // Snapshot reads alone allow a concurrent writer to advance a parent on
        // the other side of a merge. Fence the project and both sets of heads
        // without changing their content revisions, timestamps or history.
        if (fence) {
            await this.database
                .collection('projects')
                .updateOne(
                    { _id: new OID(projectId) },
                    { $set: { workspaceTaskFence: new OID() } },
                    { session }
                );
            if (copies.length)
                await this.raw.updateMany(
                    {
                        _id: { $in: copies.map((c) => new OID(c.head)) },
                        ...this.supportedSchema,
                        projectId: new OID(projectId),
                        isMutableHead: true
                    },
                    { $set: { mergeFence: new OID() } },
                    { session }
                );
        }
        const rows = await this.raw
            .find(
                {
                    ...this.supportedSchema,
                    projectId: new OID(projectId),
                    isMutableHead: true,
                    ...(branch
                        ? {
                              workspaceBranch: branch,
                              stageId: { $in: active(stages).map(([id]) => id) }
                          }
                        : { _id: { $in: copies.map((c) => new OID(c.head)) } })
                },
                {
                    session,
                    projection: { stageId: 1, contentRevision: 1, parentId: 1, workspaceBranch: 1 }
                }
            )
            .toArray();
        return (
            rows.length === copies.length &&
            copies.every((c) =>
                rows.some(
                    (r) =>
                        String(r._id) === c.head &&
                        r.stageId === c.stageId &&
                        (r.workspaceBranch ?? '') === branch &&
                        (r.parentId ? String(r.parentId) : null) === c.parentId &&
                        (r.contentRevision ?? 0) === c.revision
                )
            )
        );
    }

    async readCanvasHead(id: string) {
        const stored = await this.raw.findOne({ _id: new OID(id) });
        if (!stored) return null;
        const row = projectSlides(stored);
        const checkpoints: CanvasCheckpoint[] = row.canvasCheckpoints ?? [];
        const indexUpdate: string | undefined = row.canvasIndex;
        return {
            ...this.expose(this.fromDB(row)),
            checkpoints,
            indexUpdate,
            history: row.canvasHistory as string | undefined
        };
    }
    /** A partial first save must not re-expose legacy canvas bytes the reader suppressed. */
    private async writeSlides(
        id: string | ObjectId,
        expected: number,
        fields: Document,
        session?: ClientSession
    ) {
        // A main edit stays a single conditional update. Branch writes also need to
        // serialize with archive/restore on the workspace ref, including from an
        // already-connected visual editor on another gateway.
        const guard = {
            ...this.head(id, expected),
            ...(!session ? { workspaceBranch: { $in: [null, ''] } } : {})
        };
        const options = session ? { session } : { writeConcern: { w: 'majority' as const } };
        const written = await this.raw.updateOne(
            {
                ...guard,
                $and: [
                    ...guard.$and,
                    {
                        $or: [
                            { 'content.slideSchema': 2 },
                            { 'content.slides.layers.type': { $ne: 'background' } }
                        ]
                    }
                ]
            },
            { $set: fields },
            options
        );
        if (written.matchedCount) return written;
        // Only retry when this exact revision still contains the old layers. Keep the
        // unaffected slides' checkpoints and any freshly supplied history or index.
        const legacy = { ...guard, 'content.slides.layers.type': 'background' };
        const row = await this.raw.findOne(legacy, { session });
        if (!row) return written;
        if (moveCommitBackgrounds(row)?.review.length)
            throw Error(
                'Review legacy background settings before editing working copy ' + String(id)
            );
        const projected = projectSlides(row);
        const $unset: Document = {};
        if (!('canvasIndex' in fields)) $unset.canvasIndex = '';
        if (!('canvasHistory' in fields)) $unset.canvasHistory = '';
        return this.raw.updateOne(
            legacy,
            { $set: { canvasCheckpoints: projected.canvasCheckpoints ?? [], ...fields }, $unset },
            options
        );
    }
    async saveHeadSnapshot(
        commitId: string,
        expected: number,
        snapshot: CommitInsertData,
        canvasCheckpoints?: CanvasCheckpoint[],
        snapshotId?: string
    ) {
        return this.database.client.withSession((session) =>
            session.withTransaction(
                () =>
                    this.stageHeadSnapshot(session, commitId, expected, snapshot, {
                        canvasCheckpoints,
                        snapshotId
                    }),
                { writeConcern: { w: 'majority' } }
            )
        );
    }

    /**
     * Saves a working copy as a version inside the caller's transaction, so it lands together
     * with the caller's other writes or not at all. The working copy then holds `snapshot`'s
     * slides, with its canvas records, slide index and slide history when given.
     */
    async stageHeadSnapshot(
        session: ClientSession,
        commitId: string,
        expected: number,
        snapshot: CommitInsertData,
        extra: {
            canvasCheckpoints?: CanvasCheckpoint[];
            canvasIndex?: string;
            canvasHistory?: string;
            snapshotId?: string;
        } = {}
    ) {
        const now = Date.now();
        const row = {
            ...this.toRaw(snapshot),
            _id: new OID(extra.snapshotId),
            _version: this.currentVersion,
            createdAt: now,
            updatedAt: now
        };
        await this.raw.insertOne(row, { session });
        const result = await this.writeSlides(
            commitId,
            expected,
            {
                parentId: row._id,
                'content.slides': projectSlides(snapshot).content.slides,
                'content.slideSchema': 2,
                ...(extra.canvasCheckpoints ? { canvasCheckpoints: extra.canvasCheckpoints } : {}),
                ...(extra.canvasIndex ? { canvasIndex: extra.canvasIndex } : {}),
                ...(extra.canvasHistory !== undefined
                    ? { canvasHistory: extra.canvasHistory }
                    : {}),
                contentRevision: expected + 1,
                updatedAt: now
            },
            session
        );
        if (!result.matchedCount) throw Error('Working copy changed during save. Retry the save.');
        return row._id.toHexString();
    }

    /** The caller has proved that this archived copy still matches its immutable parent. */
    async restartExperiment(
        session: ClientSession,
        head: string,
        revision: number,
        parent: string,
        base: Pick<CommitDocument, 'id' | 'content'>
    ) {
        const result = await this.raw.updateOne(
            { ...this.head(head, revision), parentId: new OID(parent) },
            {
                $set: {
                    parentId: new OID(base.id),
                    content: projectSlides(base).content,
                    updatedAt: Date.now(),
                    contentRevision: revision + 1
                },
                $unset: { canvasIndex: '', canvasHistory: '', canvasCheckpoints: '' }
            },
            { session }
        );
        if (!result.matchedCount) throw new SlideRevisionConflict();
    }

    async updateSlides(
        id: string | ObjectId,
        slides: CommitDocument['content']['slides'],
        expected: number,
        message?: string,
        canvasCheckpoints?: CanvasCheckpoint[],
        canvasIndex?: string,
        canvasHistory?: string
    ): Promise<void> {
        const fields = {
            'content.slides': projectSlides({ content: { slides } }).content.slides,
            'content.slideSchema': 2,
            ...(canvasIndex ? { canvasIndex } : {}),
            ...(canvasHistory !== undefined ? { canvasHistory } : {}),
            ...(canvasCheckpoints ? { canvasCheckpoints } : {}),
            contentRevision: expected + 1,
            updatedAt: Date.now(),
            ...(message !== undefined ? { message } : {})
        };
        const result = await this.writeSlides(id, expected, fields);
        if (result.matchedCount) return;
        const row = await this.raw.findOne(this.head(id, expected), {
            projection: { projectId: 1, workspaceBranch: 1 }
        });
        if (!row?.workspaceBranch) throw new SlideRevisionConflict();
        await this.database.client.withSession((session) =>
            session.withTransaction(
                async () => {
                    const ref = await this.database
                        .collection<Document & { _id: string }>('workspaceHeads')
                        .updateOne(
                            {
                                _id: String(row.projectId) + ':' + row.workspaceBranch,
                                gitHidden: { $ne: true },
                                'origin.pending': { $ne: true }
                            },
                            { $set: { slideFence: new OID() } },
                            { session }
                        );
                    if (!ref.matchedCount)
                        throw new Error(
                            'This experiment is archived or unavailable. Restore it in Versions before editing.'
                        );
                    if (!(await this.writeSlides(id, expected, fields, session)).matchedCount)
                        throw new SlideRevisionConflict();
                },
                { writeConcern: { w: 'majority' } }
            )
        );
    }
}
