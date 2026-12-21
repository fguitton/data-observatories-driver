import '@tanstack/react-start/server-only';
import type { ClientSession, Db } from 'mongodb';
import { ObjectId as OID } from 'mongodb';

import type { CommitDocument, VersionBuild, VersionDocument } from '../documents';
import { type MigrationMap, type PublicDoc, BaseCollection } from './_base';
import type { CommitsCollection } from './commits.collection';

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
    readonly currentVersion = 1;

    protected readonly migrations: MigrationMap = {};
    private indexes?: Promise<unknown>;

    constructor(db: Db) {
        super(db.collection('versions'));
    }

    /** Creates the indexes once; call before a transaction writes the first version. */
    ensureIndexes() {
        this.indexes ??= this.raw
            .createIndexes([
                { key: { projectId: 1, branch: 1, createdAt: -1 }, name: 'branch_history' },
                { key: { projectId: 1, sourceCommit: 1 }, name: 'source_commit' }
            ])
            .catch((error) => {
                this.indexes = undefined;
                throw error;
            });
        return this.indexes;
    }

    /** A new version's identity, given before its snapshots are written so they can name it. */
    newId() {
        return new OID().toHexString();
    }

    /** Writes a version inside the caller's transaction, with its slides and code. */
    async stage(session: ClientSession, id: string, data: VersionInsertData) {
        await this.raw.insertOne(
            {
                ...this.toRaw(data),
                _id: new OID(id),
                _version: this.currentVersion,
                createdAt: Date.now()
            },
            { session }
        );
    }

    /** A branch's most recently saved version ('' is main), or null when it has none. */
    async latest(projectId: string, branch: string): Promise<PublicDoc<VersionDocument> | null> {
        const [found] = await this.find(
            { projectId, branch },
            { sort: { createdAt: -1, _id: -1 }, limit: 1 }
        );
        return found ?? null;
    }

    /** One query for the Versions list, including branches with the same Git tip. */
    async latestSources(projectId: string) {
        const rows = await this.raw
            .aggregate<{ _id: string; commit: string | null }>([
                { $match: { ...this.supportedSchema, projectId } },
                { $sort: { branch: 1, createdAt: -1, _id: -1 } },
                { $group: { _id: '$branch', commit: { $first: '$sourceCommit' } } }
            ])
            .toArray();
        return new Map(rows.map((row) => [row._id, row.commit]));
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
