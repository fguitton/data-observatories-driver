import '@tanstack/react-start/server-only';
import type { ClientSession, Db } from 'mongodb';
import { ObjectId as OID } from 'mongodb';

import type { CommitDocument, VersionBuild, VersionDocument } from '../documents';
import { type MigrationMap, type PublicDoc, BaseCollection } from './_base';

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

    async findByIds(ids: string[]): Promise<PublicDoc<VersionDocument>[]> {
        const valid = ids.filter((id) => OID.isValid(id));
        return valid.length ? this.find({ _id: { $in: valid.map((id) => new OID(id)) } }) : [];
    }

    /** Records how the version built. A build result is written once, after a pending start. */
    async setBuild(id: string, build: VersionBuild) {
        await this.raw.updateOne(
            { _id: new OID(id), 'build.status': 'pending' },
            { $set: { build } },
            { writeConcern: { w: 'majority' } }
        );
    }
}
