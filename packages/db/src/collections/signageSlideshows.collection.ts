import '@tanstack/react-start/server-only';
import { ObjectId, type ClientSession, type Db, type Document } from 'mongodb';

import type { SignageSlideshowDocument } from '../documents';
import { BaseCollection, type MigrationMap, type PublicDoc, toEpoch } from './_base';

export interface Playback {
    config: number;
    /** The entry on screen, so a save can find it again wherever it moved (GAL-69). */
    entryId: string | null;
    index: number;
    phase: 'display' | 'gap';
    current: { projectId: string; commitId: string; slideId: string } | null;
    deadline: Date;
}
export interface Planner {
    owner: string;
    epoch: number;
    until: Date;
    now: Date;
    playback?: Playback;
}

export class SignageSlideshowsCollection extends BaseCollection<SignageSlideshowDocument> {
    readonly collectionName = 'signageSlideshows';
    readonly currentVersion = 3;

    protected readonly migrations: MigrationMap = {
        0: (doc) => ({
            ...doc,
            createdAt: toEpoch(doc.createdAt ?? Date.now()),
            updatedAt: toEpoch(doc.updatedAt ?? Date.now())
        }),
        // A loop gains a draft and a published state (GAL-63): what plays is its first draft, and
        // the version the planner already keeps its place against is what plays.
        1: (doc) => ({
            ...doc,
            draft: {
                layout: doc.layout,
                entries: Array.isArray(doc.entries) ? doc.entries : [],
                defaultDisplayDurationMs: doc.defaultDisplayDurationMs,
                defaultGapDurationMs: doc.defaultGapDurationMs,
                gapMode: doc.gapMode
            },
            review: null,
            declined: null,
            liveRevision: doc.updatedAt
        }),
        // Displays gain schedules (GAL-64): a loop set on displays plays there all day, every
        // day, as it did, in its draft and any request too. The place it holds stays valid, and a
        // waiting request was made against what plays now.
        2: ({ targetWallIds, ...doc }) => {
            const walls: string[] = Array.isArray(targetWallIds) ? targetWallIds : [];
            const schedule = walls.length
                ? [
                      {
                          id: 'always',
                          wallIds: walls,
                          days: [0, 1, 2, 3, 4, 5, 6],
                          fromMinute: 0,
                          toMinute: 1440,
                          firstDate: null,
                          lastDate: null,
                          timeZone: 'Europe/London'
                      }
                  ]
                : [];
            return {
                ...doc,
                schedule,
                draft: { ...doc.draft, schedule },
                review: doc.review
                    ? {
                          ...doc.review,
                          content: { ...doc.review.content, schedule },
                          liveRevision: doc.liveRevision
                      }
                    : null
            };
        }
    };

    constructor(db: Db) {
        super(db.collection('signageSlideshows'));
    }

    /** Several loops share a display at different times now (GAL-64): one each is gone. */
    async ensureIndexes(): Promise<void> {
        await this.raw.dropIndex('enabled_target_wall_unique').catch((error: unknown) => {
            const code = (error as { codeName?: string }).codeName;
            if (code !== 'IndexNotFound' && code !== 'NamespaceNotFound') throw error;
        });
    }

    protected fromDB(doc: Document): SignageSlideshowDocument {
        const { planner: _planner, ...publicFields } = doc;
        const base = super.fromDB(publicFields) as SignageSlideshowDocument;
        return {
            ...base,
            collaborators: Array.isArray(base.collaborators) ? base.collaborators : [],
            entries: Array.isArray(base.entries) ? base.entries : [],
            schedule: Array.isArray(base.schedule) ? base.schedule : []
        };
    }

    /**
     * Write only if the loop is still at the versions the writer holds: the draft's (`updatedAt`),
     * what plays (`liveRevision`) and the request it answers (`reviewId`). Callers move the versions
     * their write changes. Returns null when the loop changed or is gone.
     */
    async writeIf(
        id: string,
        expected: { updatedAt?: number; liveRevision?: number; reviewId?: string },
        $set: Partial<Omit<SignageSlideshowDocument, '_id' | '_version' | 'createdAt'>>
    ): Promise<PublicDoc<SignageSlideshowDocument> | null> {
        const result = await this.raw.findOneAndUpdate(
            {
                ...(await this.currentId(id)),
                deletedAt: null,
                ...(expected.updatedAt === undefined ? {} : { updatedAt: expected.updatedAt }),
                ...(expected.liveRevision === undefined
                    ? {}
                    : { liveRevision: expected.liveRevision }),
                ...(expected.reviewId === undefined ? {} : { 'review.id': expected.reviewId })
            },
            { $set: { ...$set, _version: this.currentVersion } },
            { returnDocument: 'after' }
        );
        return result ? this.expose(this.fromDB(result)) : null;
    }

    // The lease lives on the configuration record so a disable or edit fences
    // in-flight transitions without relying on the delivery of notifications.
    async claimPlanner(id: string, owner: string, ttlMs: number) {
        const expired = { $lte: [{ $ifNull: ['$planner.until', new Date(0)] }, '$$NOW'] };
        const row = await this.raw.findOneAndUpdate(
            {
                _id: new ObjectId(id),
                enabled: true,
                deletedAt: null,
                $or: [{ 'planner.owner': owner }, { $expr: expired }]
            },
            [
                {
                    $set: {
                        'planner.owner': { $literal: owner },
                        'planner.now': '$$NOW',
                        'planner.until': { $add: ['$$NOW', ttlMs] },
                        'planner.epoch': {
                            $add: [{ $ifNull: ['$planner.epoch', 0] }, { $cond: [expired, 1, 0] }]
                        }
                    }
                }
            ],
            { returnDocument: 'after', projection: { planner: 1 }, writeConcern: { w: 'majority' } }
        );
        return (row?.planner as Planner | undefined) ?? null;
    }

    /** Hand back this owner's planner lease so that the next planner claims it at once. */
    async releasePlanner(id: string, owner: string) {
        await this.raw.updateOne(
            { _id: new ObjectId(id), 'planner.owner': owner },
            [{ $set: { 'planner.until': '$$NOW' } }],
            { writeConcern: { w: 'majority' } }
        );
    }

    async readPlanner(id: string) {
        const row = await this.raw.findOne(
            { _id: new ObjectId(id), $expr: { $gt: ['$planner.until', '$$NOW'] } },
            { projection: { planner: 1 } }
        );
        return (row?.planner as Planner | undefined) ?? null;
    }

    async publishPlanner(id: string, lease: Planner, playback: Playback, session: ClientSession) {
        const result = await this.raw.updateOne(
            {
                _id: new ObjectId(id),
                enabled: true,
                deletedAt: null,
                liveRevision: playback.config,
                'planner.owner': lease.owner,
                'planner.epoch': lease.epoch,
                $expr: { $gt: ['$planner.until', '$$NOW'] }
            },
            { $set: { 'planner.playback': playback }, $inc: { 'planner.publications': 1 } },
            { session }
        );
        return result.matchedCount === 1;
    }

    async findActive(): Promise<PublicDoc<SignageSlideshowDocument>[]> {
        return this.find({ enabled: true, deletedAt: null });
    }

    async findAccessible(
        email: string,
        hasGlobalAccess: boolean
    ): Promise<PublicDoc<SignageSlideshowDocument>[]> {
        return this.find(
            hasGlobalAccess
                ? { deletedAt: null }
                : {
                      deletedAt: null,
                      $or: [{ createdBy: email }, { 'collaborators.email': email }]
                  },
            { sort: { updatedAt: -1 } }
        );
    }

    /** The loops that are on and scheduled on a display at some time (GAL-64). */
    async findEnabledOnWall(wallId: string): Promise<PublicDoc<SignageSlideshowDocument>[]> {
        return this.find({ enabled: true, deletedAt: null, 'schedule.wallIds': wallId });
    }
}
