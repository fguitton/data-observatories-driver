import '@tanstack/react-start/server-only';
import { isDeepStrictEqual } from 'node:util';

import type { ClientSession, Db } from 'mongodb';
import { ObjectId as OID } from 'mongodb';

import type { CommitDocument, VersionBuild, VersionDocument } from '../documents';
import { workspaceSettings } from '../workspaceSettings';
import { type MigrationMap, type PublicDoc, BaseCollection } from './_base';
import type { CommitsCollection } from './commits.collection';
import { archiveIdle } from './idleExperiments';
import { sequences, validNumber, versionParents } from './versionNumbers';

type VersionInsertData = Omit<VersionDocument, '_id' | 'id' | 'createdAt' | '_version'>;

/** Both sides of the relationship must name the same project, branch and format. */
export function matchesSnapshot(
    version: Pick<VersionDocument, 'id' | 'projectId' | 'branch' | 'snapshots'>,
    snapshot: Pick<
        CommitDocument,
        | 'id'
        | 'versionId'
        | 'workspaceBranch'
        | 'stageId'
        | 'projectId'
        | 'isAutoSave'
        | 'isMutableHead'
    >
) {
    return (
        !snapshot.isAutoSave &&
        !snapshot.isMutableHead &&
        snapshot.versionId === version.id &&
        snapshot.projectId === version.projectId &&
        (snapshot.workspaceBranch ?? '') === version.branch &&
        version.snapshots.filter((s) => s.stageId === snapshot.stageId).length === 1 &&
        version.snapshots.some((s) => s.commitId === snapshot.id && s.stageId === snapshot.stageId)
    );
}

/** Validate every format, including those not selected in the publication dialog. */
export async function versionSlides(
    commits: Pick<CommitsCollection, 'findById'>,
    version: PublicDoc<VersionDocument>,
    selected: PublicDoc<CommitDocument>
) {
    if (!matchesSnapshot(version, selected)) return null;
    const slides = [];
    for (const link of version.snapshots) {
        const snapshot =
            link.commitId === selected.id ? selected : await commits.findById(link.commitId);
        if (!snapshot || snapshot.stageId !== link.stageId || !matchesSnapshot(version, snapshot))
            return null;
        slides.push(snapshot.content);
    }
    return slides;
}

/** Paired versions (VER-01): one row per *Save version* or merge, holding slides and code. */
export class VersionsCollection extends BaseCollection<VersionDocument> {
    readonly collectionName = 'versions';
    readonly currentVersion = 2;

    protected readonly migrations: MigrationMap = {
        1: (row) => ({
            ...row,
            configuration: null,
            parents: null,
            ...(row.number === undefined ? { pendingNumber: true } : {})
        })
    };
    private indexes?: Promise<unknown>;

    constructor(private readonly database: Db) {
        super(database.collection('versions'));
    }

    archiveIdleExperiments(now: number, notify: (project: string, branch: string) => void) {
        return archiveIdle(this.database, now, notify);
    }

    /** Creates the indexes once; call before a transaction writes the first version. */
    ensureIndexes() {
        this.indexes ??= this.raw
            .createIndexes([
                { key: { projectId: 1, branch: 1, createdAt: -1 }, name: 'branch_history' },
                { key: { projectId: 1, sourceCommit: 1 }, name: 'source_commit' },
                {
                    key: { projectId: 1, number: 1 },
                    unique: true,
                    partialFilterExpression: { number: { $exists: true } },
                    name: 'project_version'
                },
                { key: { projectId: 1, branch: 1, number: -1 }, name: 'branch_versions' }
            ])
            .catch((error) => {
                this.indexes = undefined;
                throw error;
            });
        return this.indexes;
    }

    // Disposable derivatives, separate from immutable versions. Unavailable entries
    // are rebuilt from the snapshots, so neither backup nor upgrade depends on this cache.
    private previewIndex?: Promise<string>;
    async derivative(project: string, key: string, generate: () => Promise<string>) {
        const cache = this.database.collection<{
            _id: string;
            schema: 1;
            value: string;
            expires: Date;
        }>('versionPreviewCache');
        const _id = project + ':1:' + key;
        this.previewIndex ??= cache
            .createIndex({ expires: 1 }, { expireAfterSeconds: 0 }, {})
            .catch((error) => {
                this.previewIndex = undefined;
                throw error;
            });
        await this.previewIndex;
        const cached = await cache.findOne({ _id, schema: 1 });
        if (cached) return cached.value;
        const value = await generate();
        if (value.length < 256000)
            await cache.updateOne(
                { _id },
                {
                    $setOnInsert: {
                        schema: 1,
                        value,
                        expires: new Date(Date.now() + 30 * 86400000)
                    }
                },
                { upsert: true }
            );
        return value;
    }

    /** A new version's identity, given before its snapshots are written so they can name it. */
    newId() {
        return new OID().toHexString();
    }

    /** Only project-owned, validated settings belong to the immutable version. */
    async configuration(project: string, branch: string, session?: ClientSession) {
        const projectId = branch ? project + ':' + branch : project;
        const row = await this.database
            .collection('config')
            .findOne(
                { scope: 'workspace', projectId, key: 'workspace.' + projectId },
                { session, projection: { version: 1, value: 1 } }
            );
        if (row && !validNumber(row.version)) throw Error('Invalid program settings revision');
        return {
            version: row?.version ?? 0,
            value: workspaceSettings.parse(row ? row.value : { sdk: 1, schedules: {} })
        };
    }

    async mergeSettings(
        session: ClientSession,
        project: string,
        branch: string,
        version: number,
        value: import('../workspaceSettings').Settings,
        actor: string
    ) {
        const projectId = branch ? project + ':' + branch : project;
        const result = await this.database.collection('config').updateOne(
            { scope: 'workspace', projectId, key: 'workspace.' + projectId, version },
            {
                $set: {
                    value: workspaceSettings.parse(value),
                    updatedBy: actor,
                    updatedAt: new Date().toISOString(),
                    encrypted: false
                },
                $inc: { version: 1 }
            },
            { session, upsert: version === 0 }
        );
        return !!(result.matchedCount || result.upsertedCount);
    }

    /** Writes a version inside the caller's transaction, with its slides and code. */
    async stage(session: ClientSession, id: string, data: VersionInsertData) {
        const project = data.projectId;
        const sequence = await sequences(this.database).findOneAndUpdate(
            { _id: project },
            { $inc: { last: 1 } },
            { upsert: true, returnDocument: 'after', session }
        );
        if (
            !sequence ||
            !validNumber(sequence.last) ||
            (await this.raw.findOne(
                {
                    projectId: project,
                    $or: [{ number: { $gte: sequence.last } }, { number: { $exists: false } }]
                },
                { session, projection: { _id: 1 } }
            ))
        )
            throw Error('Missing or stale project version sequence. Check the restored database.');
        const configuration = await this.configuration(project, data.branch, session);
        if (data.configuration && !isDeepStrictEqual(data.configuration, configuration))
            throw Error('Program settings changed. Review the changes and try again.');
        const parents = await versionParents(this.database, session, project, data.snapshots);
        await this.raw.insertOne(
            {
                ...this.toRaw(data),
                number: sequence.last,
                parents,
                configuration,
                _id: new OID(id),
                _version: this.currentVersion,
                createdAt: Date.now()
            },
            { session }
        );
    }

    /** Read the schema marker with every projected row. A missing marker means legacy schema zero. */
    async matchingSources(
        projectId: string,
        history: string[]
    ): Promise<Pick<PublicDoc<VersionDocument>, 'id' | 'sourceCommit' | 'number'>[]> {
        return this.find(
            { projectId, sourceCommit: { $in: history } },
            {
                projection: { _id: 1, _version: 1, sourceCommit: 1, number: 1 },
                sort: { number: -1 }
            }
        );
    }

    /** Stable cursor even if a newer save lands between pages. Never load settings or slides for a list. */
    async page(projectId: string, before?: number, branch?: string, limit = 30) {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
            throw Error('Choose 1 to 50 versions');
        const rows = await this.find(
            {
                projectId,
                ...(branch !== undefined ? { branch } : {}),
                number: before ? { $lt: before } : { $gt: 0 }
            },
            {
                projection: {
                    _id: 1,
                    _version: 1,
                    branch: 1,
                    number: 1,
                    parents: 1,
                    message: 1,
                    kind: 1,
                    git: 1,
                    createdAt: 1,
                    sourceCommit: 1,
                    'build.status': 1,
                    authorEmail: 1,
                    snapshots: 1
                },
                sort: { number: -1 },
                limit: limit + 1
            }
        );
        const page = rows.slice(0, limit);
        const parents = [...new Set(page.flatMap((v) => v.parents ?? []))];
        const links = new Map(
            (parents.length
                ? await this.find(
                      { projectId, _id: { $in: parents.map((id) => new OID(id)) } },
                      { projection: { _id: 1, _version: 1, branch: 1, number: 1, sourceCommit: 1 } }
                  )
                : []
            ).map((v) => [v.id, v])
        );
        const releases = await this.database
            .collection('commits')
            .find(
                {
                    projectId: new OID(projectId),
                    _id: {
                        $in: page.flatMap((v) => v.snapshots.map((link) => new OID(link.commitId)))
                    },
                    releaseNumber: { $gt: 0 }
                },
                { projection: { releaseNumber: 1, stageId: 1, versionId: 1 } }
            )
            .toArray();
        const items = page.map((v) => ({
            author: v.authorEmail,
            ancestry:
                v.parents?.map((id) => {
                    const p = links.get(id);
                    return p ? { number: p.number, branch: p.branch } : null;
                }) ?? null,
            releases: releases
                .filter((r) => r.versionId === v.id)
                .map((r) => ({ format: r.stageId as string, number: r.releaseNumber as number })),
            sourceChanged:
                v.parents === null
                    ? null
                    : (v.sourceCommit ?? null) !==
                      (links.get(v.parents?.[0] ?? '')?.sourceCommit ?? null),
            snapshots: v.snapshots,
            number: v.number!,
            branch: v.branch,
            parents: v.parents?.length ?? null,
            message: v.message,
            kind: v.kind,
            git: v.git,
            createdAt: v.createdAt,
            source: v.sourceCommit,
            status: v.build.status,
            formats: v.snapshots.map((s) => s.stageId)
        }));
        return { items, before: rows.length > limit ? items.at(-1)!.number : null };
    }

    async numbered(projectId: string, number: number) {
        if (!validNumber(number)) throw Error('Invalid version number');
        return this.findOne({ projectId, number });
    }

    /** A branch's most recently saved version ('' is main), or null when it has none. */
    async latest(projectId: string, branch: string): Promise<PublicDoc<VersionDocument> | null> {
        const [found] = await this.find(
            { projectId, branch, kind: { $ne: 'migrated' } },
            { sort: { number: -1, createdAt: -1, _id: -1 }, limit: 1 }
        );
        return found ?? null;
    }

    /** Compare each branch to its own save even when two branches share a Git tip. */
    async latestSources(projectId: string) {
        const rows = await this.raw
            .aggregate<{
                _id: string;
                commit: string | null;
                settings?: import('../workspaceSettings').Settings;
            }>([
                { $match: { ...this.supportedSchema, projectId, kind: { $ne: 'migrated' } } },
                { $sort: { branch: 1, number: -1, createdAt: -1, _id: -1 } },
                {
                    $group: {
                        _id: '$branch',
                        commit: { $first: '$sourceCommit' },
                        settings: { $first: '$configuration.value' }
                    }
                }
            ])
            .toArray();
        const saved = new Map(rows.map((row) => [row._id, row]));
        const changed = new Set<string>();
        const defaults = { sdk: 1, schedules: {} };
        const current = await this.database
            .collection('config')
            .find(
                { scope: 'workspace', projectId: { $regex: '^' + projectId + '(?::|$)' } },
                { projection: { projectId: 1, value: 1 } }
            )
            .toArray();
        const configs = new Map(
            current.map((row) => [row.projectId.slice(projectId.length + 1), row.value])
        );
        for (const branch of new Set([...saved.keys(), ...configs.keys()])) {
            const latest = saved.get(branch);
            if (
                !isDeepStrictEqual(
                    latest ? latest.settings : defaults,
                    configs.get(branch) ?? defaults
                )
            )
                changed.add(branch);
        }
        return { saved, changed };
    }

    async findByIds(ids: string[]): Promise<PublicDoc<VersionDocument>[]> {
        const valid = ids.filter((id) => OID.isValid(id));
        return valid.length ? this.find({ _id: { $in: valid.map((id) => new OID(id)) } }) : [];
    }

    /** Records how the version built. A build result is written once, after a pending start. */
    async setBuild(id: string, build: VersionBuild) {
        const filter = { ...this.supportedSchema, _id: new OID(id), _version: this.currentVersion };
        if (build.status !== 'pending') {
            const written = await this.raw.updateOne(
                { ...filter, 'build.status': 'pending' },
                { $set: { build } },
                { writeConcern: { w: 'majority' } }
            );
            if (written.matchedCount) return build;
        }
        const winner = await this.raw.findOne<{ build: VersionBuild }>(filter, {
            projection: { build: 1 },
            readConcern: { level: 'majority' }
        });
        if (!winner) throw Error('Saved version missing or unsupported schema');
        return winner.build;
    }
}
