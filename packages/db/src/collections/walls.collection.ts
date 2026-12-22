import type { ClientSession, Db, Document } from 'mongodb';
import '@tanstack/react-start/server-only';

import type { WallDocument } from '../documents';
import { type MigrationMap, type PublicDoc, toEpoch, BaseCollection } from './_base';
import { roomTransition, supportedRoom } from './roomTransition';

/** How a takeover request ended. */
export interface TakeoverOutcome {
    allow: boolean;
    reason: 'approved' | 'denied' | 'timeout' | 'withdrawn' | 'invalid' | 'unknown_wall';
}

/**
 * A takeover request for a busy wall (decisions 5, 24, 25, 38, 93; GAL-48, GAL-66), kept on the
 * wall so any gateway can answer it, lapse it or tell its requester how it ended. A wall has one:
 * a newer request replaces it.
 */
export interface TakeoverRequest {
    requestId: string;
    /** Who answers: the room's Galleries, or an operator for a signage wall. */
    approver: 'room' | 'operator';
    /** What the wall shows once granted: Studio's live draft, or a Gallery's choice. */
    source: 'live' | 'gallery';
    /** The wall's binding revision when the room was asked; the room's yes binds only over it. */
    revision: number;
    requesterEmail: string | null;
    requesterName: string | null;
    projectId: string;
    commitId: string;
    slideId: string;
    loopName: string | null;
    /** A relaunch of the presentation on its newer release, from slide 1 (GAL-60). */
    relaunch: { from: number | null; to: number | null } | null;
    requestedAt: number;
    expiresAt: number;
    /** Where the requester waits: its gateway (cluster boot) and connection. A yes runs there. */
    requester: { gateway: string; peer: string };
    /** How it ended; null while it waits. */
    outcome: TakeoverOutcome | null;
}

export class WallsCollection extends BaseCollection<WallDocument> {
    readonly collectionName = 'walls';
    readonly currentVersion = 2;
    /** Avoid replacing another operator's check or applying a stale stop to a new run. */
    async changeTimingProbe(
        id: string,
        launchId: string | null,
        previousUntil: number | null,
        timingProbe: WallDocument['timingProbe']
    ) {
        const result = await this.raw.updateOne(
            {
                ...(await this.currentId(id)),
                launchId,
                'timingProbe.until': previousUntil
            },
            { $set: { timingProbe, updatedAt: Date.now() } }
        );
        return result.matchedCount === 1;
    }
    protected override get supportedSchema() {
        return { $and: [...super.supportedSchema.$and, supportedRoom] };
    }

    protected readonly migrations: MigrationMap = {
        0: (doc) => ({
            ...doc,
            createdAt: toEpoch(doc.createdAt ?? Date.now()),
            lastSeen: toEpoch(doc.lastSeen ?? Date.now()),
            ...(doc.updatedAt != null ? { updatedAt: toEpoch(doc.updatedAt) } : {})
        }),
        1: (doc) => doc
    };

    async taskBinding(project: string, commit: string, session?: import('mongodb').ClientSession) {
        const filter = {
            ...this.supportedSchema,
            boundSource: { $in: ['gallery', 'signage'] },
            boundProjectId: project,
            boundCommitId: commit
        };
        if (!session) return !!(await this.raw.findOne(filter, { projection: { _id: 1 } }));
        return !!(
            await this.raw.updateOne(
                filter,
                { $set: { workspaceTaskFence: crypto.randomUUID() } },
                { session }
            )
        ).matchedCount;
    }
    constructor(db: Db) {
        super(db.collection('walls'));
    }

    protected fromDB(doc: Document): WallDocument {
        const {
            boundByEmail: _owner,
            workspaceTaskFence: _fence,
            navigationLog: _log,
            roomHistory: _history,
            takeoverRequest: _request,
            ...visible
        } = doc;
        const base = super.fromDB(visible) as unknown as WallDocument & {
            wallId: unknown;
            name: unknown;
            boundProjectId?: unknown;
            boundCommitId?: unknown;
            boundSlideId?: unknown;
        };

        return {
            ...base,
            wallId: typeof base.wallId === 'string' ? base.wallId : String(base.wallId ?? ''),
            name: typeof base.name === 'string' ? base.name : String(base.name ?? ''),
            boundProjectId: base.boundProjectId ? String(base.boundProjectId) : null,
            boundCommitId: base.boundCommitId ? String(base.boundCommitId) : null,
            boundSlideId: base.boundSlideId ? String(base.boundSlideId) : null
        };
    }

    /** Flag a live binding kept only because peer presence stayed unknown (Needs attention). */
    async markPresenceUnknown(wallId: string, revision: number, since: number) {
        await this.raw.updateOne(
            {
                ...this.supportedSchema,
                wallId,
                bindingRevision: revision,
                presenceUnknownSince: null
            },
            { $set: { presenceUnknownSince: since } }
        );
    }

    async clearPresenceUnknown(wallId: string, revision: number) {
        await this.raw.updateOne(
            { ...this.supportedSchema, wallId, bindingRevision: revision },
            { $set: { presenceUnknownSince: null } }
        );
    }

    /**
     * Ask for the wall, replacing any earlier request. With a fence, only while the wall's binding
     * is still that revision. Returns null when refused, else the request it replaced, if any.
     */
    async openTakeoverRequest(wallId: string, request: TakeoverRequest, fence: number | null) {
        const row = await this.raw.findOneAndUpdate(
            {
                ...this.supportedSchema,
                wallId,
                ...(fence === null
                    ? {}
                    : fence === 0
                      ? { $or: [{ bindingRevision: { $exists: false } }, { bindingRevision: 0 }] }
                      : { bindingRevision: fence })
            },
            { $set: { takeoverRequest: request } },
            { projection: { takeoverRequest: 1 }, writeConcern: { w: 'majority' } }
        );
        if (!row) return null;
        return { replaced: (row.takeoverRequest as TakeoverRequest | undefined) ?? null };
    }

    /** The wall's latest request, waiting or ended. */
    async takeoverRequest(wallId: string) {
        const row = await this.raw.findOne(
            { ...this.supportedSchema, wallId },
            { projection: { takeoverRequest: 1 } }
        );
        return (row?.takeoverRequest as TakeoverRequest | undefined) ?? null;
    }

    /**
     * Settle a waiting request once, whoever settles it: it leaves the queue and the room. Returns
     * it as it was, or null when it had already ended, been replaced or did not match.
     */
    async settleTakeoverRequest(
        wallId: string,
        requestId: string,
        outcome: TakeoverOutcome,
        when: {
            approver?: TakeoverRequest['approver'];
            requesterPeer?: string;
            unexpiredAt?: number;
            expiredAt?: number;
        } = {}
    ) {
        const row = await this.raw.findOneAndUpdate(
            {
                ...this.supportedSchema,
                wallId,
                'takeoverRequest.requestId': requestId,
                'takeoverRequest.outcome': null,
                ...(when.approver ? { 'takeoverRequest.approver': when.approver } : {}),
                ...(when.requesterPeer
                    ? { 'takeoverRequest.requester.peer': when.requesterPeer }
                    : {}),
                ...(when.unexpiredAt === undefined
                    ? {}
                    : { 'takeoverRequest.expiresAt': { $gt: when.unexpiredAt } }),
                ...(when.expiredAt === undefined
                    ? {}
                    : { 'takeoverRequest.expiresAt': { $lte: when.expiredAt } })
            },
            { $set: { 'takeoverRequest.outcome': outcome } },
            { projection: { takeoverRequest: 1 }, writeConcern: { w: 'majority' } }
        );
        return (row?.takeoverRequest as TakeoverRequest | undefined) ?? null;
    }

    /** A granted request whose binding then failed ends as that failure. */
    async recordTakeoverOutcome(wallId: string, requestId: string, outcome: TakeoverOutcome) {
        await this.raw.updateOne(
            { ...this.supportedSchema, wallId, 'takeoverRequest.requestId': requestId },
            { $set: { 'takeoverRequest.outcome': outcome } }
        );
    }

    /** The requester waits on another connection now, after its gateway restarted. */
    async attachTakeoverRequester(
        wallId: string,
        requestId: string,
        requester: TakeoverRequest['requester']
    ) {
        const row = await this.raw.findOneAndUpdate(
            {
                ...this.supportedSchema,
                wallId,
                'takeoverRequest.requestId': requestId,
                'takeoverRequest.outcome': null
            },
            { $set: { 'takeoverRequest.requester': requester } },
            { projection: { takeoverRequest: 1 }, returnDocument: 'after' }
        );
        return (row?.takeoverRequest as TakeoverRequest | undefined) ?? null;
    }

    /** Requests still waiting and not yet lapsed at `now`, optionally for one approver. */
    async listTakeoverRequests(now: number, approver?: TakeoverRequest['approver']) {
        const rows = await this.raw
            .find({
                ...this.supportedSchema,
                'takeoverRequest.outcome': null,
                'takeoverRequest.expiresAt': { $gt: now },
                ...(approver ? { 'takeoverRequest.approver': approver } : {})
            })
            .project<{ wallId: string; name: string; takeoverRequest: TakeoverRequest }>({
                wallId: 1,
                name: 1,
                takeoverRequest: 1
            })
            .toArray();
        return rows.map(({ wallId, name, takeoverRequest }) => ({
            wallId,
            wallName: name,
            ...takeoverRequest
        }));
    }

    /** Who presents a live binding from Studio; private, so read only for a stop (decision 102). */
    async liveOwner(wallId: string, bindingRevision: number): Promise<string | null> {
        const row = await this.raw.findOne(
            { wallId, bindingRevision, boundSource: 'live' },
            { projection: { boundByEmail: 1 } }
        );
        return typeof row?.boundByEmail === 'string' ? row.boundByEmail : null;
    }

    async ownsLiveBinding(wallId: string, bindingRevision: number, boundByEmail: string) {
        return !!(await this.raw.findOne(
            { wallId, bindingRevision, boundByEmail, boundSource: 'live' },
            { projection: { _id: 1 } }
        ));
    }

    async navigationLog(wallId: string, launchId: string, commit: string) {
        const row = await this.raw.findOne(
            { wallId, launchId, boundCommitId: commit },
            { projection: { navigationLog: 1 } }
        );
        return (row?.navigationLog ?? []).filter(
            (n: { launchId: string }) => n.launchId === launchId
        ) as { launchId: string; sequence: number; slideId: string; effectiveAt: number }[];
    }
    async findByWallId(wallId: string): Promise<PublicDoc<WallDocument> | null> {
        return this.findOne({ wallId });
    }

    async refreshLivePrograms(boundCommitId: string, slides: string[]) {
        if (!slides.length) return [];
        const filter = {
            ...this.supportedSchema,
            boundCommitId,
            boundSource: 'live',
            boundSlideId: { $in: slides },
            programPreview: null
        };
        const targets = await this.raw.find(filter, { projection: { wallId: 1 } }).toArray();
        if (!targets.length) return [];
        const wallIds = targets.map((row) => row.wallId as string);
        const now = Date.now();
        await this.raw.updateMany(
            { ...filter, wallId: { $in: wallIds } },
            { $inc: { bindingRevision: 1 }, $set: { bindingTime: now, updatedAt: now } },
            { writeConcern: { w: 'majority' } }
        );
        return wallIds;
    }

    private bindings() {
        return this.raw as unknown as import('mongodb').Collection<
            WallDocument & {
                roomHistory: NonNullable<WallDocument['room']>[];
                navigationLog: {
                    launchId: string;
                    sequence: number;
                    slideId: string;
                    effectiveAt: number;
                }[];
            }
        >;
    }

    /** The wall record doubles as the authorization record for media requests.
     * Commit the new binding and its generation in a single conditional write. */
    async changeBinding(
        wallId: string,
        expected: number,
        next: {
            projectId: string;
            commitId: string;
            slideId: string;
            launchId?: string;
            bindingTime?: number;
            boundByEmail?: string;
            programPreview?: WallDocument['programPreview'];
            /** What this binding replaced, given back when it ends; cleared otherwise. */
            previous?: WallDocument['previousBinding'];
            source: NonNullable<WallDocument['boundSource']>;
        } | null,
        session?: ClientSession,
        room?: WallDocument['room']
    ): Promise<boolean> {
        const bindings = this.bindings();
        const result = await bindings.updateOne(
            {
                ...this.supportedSchema,
                wallId,
                ...(next?.programPreview ? { allowLivePreview: true } : {}),
                ...(expected === 0
                    ? { $or: [{ bindingRevision: { $exists: false } }, { bindingRevision: 0 }] }
                    : { bindingRevision: expected })
            },
            {
                $set: {
                    boundByEmail: next?.source === 'live' ? (next.boundByEmail ?? null) : null,
                    programPreview: next?.programPreview ?? null,
                    previousBinding: next?.previous ?? null,
                    room: room ?? null,
                    launchId: next?.launchId ?? null,
                    bindingTime: next?.bindingTime ?? Date.now(),
                    boundProjectId: next?.projectId ?? null,
                    boundCommitId: next?.commitId ?? null,
                    boundSlideId: next?.slideId ?? null,
                    boundSource: next?.source ?? null,
                    presenceUnknownSince: null,
                    updatedAt: Date.now()
                },
                $push: {
                    ...(room?.previous && room.previous.launchId !== room.current?.launchId
                        ? {
                              roomHistory: { $each: [room], $slice: -64 }
                          }
                        : {}),
                    ...(next?.launchId && (next.source === 'gallery' || next.source === 'signage')
                        ? {
                              navigationLog: {
                                  $each: [
                                      {
                                          launchId: next.launchId,
                                          sequence: expected + 1,
                                          slideId: next.slideId,
                                          effectiveAt: next.bindingTime ?? Date.now()
                                      }
                                  ],
                                  $slice: -128
                              }
                          }
                        : {})
                },
                $inc: { bindingRevision: 1 }
            },
            session ? { session } : { writeConcern: { w: 'majority' } }
        );
        return result.matchedCount === 1;
    }

    // An approved takeover, from Studio or the Gallery, is durable across planner changes. Only
    // write walls whose desired presentation changed, including transitions into blank gaps.
    async publishSignage(
        ids: string[],
        current: { projectId: string; commitId: string; slideId: string } | null,
        session: ClientSession
    ) {
        const desired = {
            boundSource: 'signage' as const,
            boundProjectId: current?.projectId ?? null,
            boundCommitId: current?.commitId ?? null,
            boundSlideId: current?.slideId ?? null
        };
        // The planner transaction already serialises playback. Read only walls changing
        // phase, then fence every write so signage cannot displace an approved takeover.
        const changes = await this.find(
            {
                wallId: { $in: ids },
                boundSource: { $nin: ['live', 'gallery'] },
                $nor: [desired]
            },
            { session }
        );
        for (const wall of changes) {
            const at = Date.now();
            const same =
                current &&
                wall.boundSource === 'signage' &&
                wall.boundCommitId === current.commitId;
            const launchId = same && wall.launchId ? wall.launchId : crypto.randomUUID();
            const next = current
                ? {
                      projectId: current.projectId,
                      commitId: current.commitId,
                      slideId: current.slideId,
                      launchId,
                      source: 'signage' as const
                  }
                : null;
            const room = roomTransition(wall, next, 'signage', undefined, at);
            if (current) {
                if (
                    !(await this.changeBinding(
                        wall.wallId,
                        wall.bindingRevision ?? 0,
                        {
                            projectId: current.projectId,
                            commitId: current.commitId,
                            slideId: current.slideId,
                            source: 'signage',
                            bindingTime: at,
                            launchId
                        },
                        session,
                        room
                    ))
                )
                    throw Error('Signage binding changed');
            } else {
                const result = await this.bindings().updateOne(
                    {
                        ...this.supportedSchema,
                        wallId: wall.wallId,
                        boundSource: { $nin: ['live', 'gallery'] }
                    },
                    {
                        $set: {
                            ...desired,
                            room,
                            launchId: null,
                            boundByEmail: null,
                            bindingTime: at,
                            updatedAt: at
                        },
                        ...(room.previous
                            ? { $push: { roomHistory: { $each: [room], $slice: -64 } } }
                            : {}),
                        $inc: { bindingRevision: 1 }
                    },
                    { session }
                );
                if (!result.matchedCount) throw Error('Signage binding changed');
            }
        }
        return changes.length;
    }

    // Reconciliation scans raw revisions before any repository reads. Do this
    // atomically, including when several gateways boot together. Live sessions
    // belonged to an editor process that no longer exists after the upgrade.
    async upgradeLegacyBindings() {
        const restore = {
            $and: [
                { $in: ['$boundSource', ['gallery', 'signage']] },
                { $ne: [{ $ifNull: ['$boundCommitId', null] }, null] },
                { $ne: [{ $ifNull: ['$boundSlideId', null] }, null] }
            ]
        };
        return this.raw.updateMany(
            {
                ...this.supportedSchema,
                bindingRevision: { $exists: false },
                boundProjectId: { $ne: null }
            },
            [
                {
                    $set: {
                        bindingRevision: 1,
                        boundSource: { $cond: [restore, '$boundSource', null] },
                        boundProjectId: { $cond: [restore, '$boundProjectId', null] },
                        boundCommitId: { $cond: [restore, '$boundCommitId', null] },
                        boundSlideId: { $cond: [restore, '$boundSlideId', null] }
                    }
                }
            ],
            { writeConcern: { w: 'majority' } }
        );
    }

    async listBindingRevisions(wallId?: string) {
        return this.raw
            .find<{ wallId: string; bindingRevision: number }>(
                { bindingRevision: { $gt: 0 }, ...(wallId ? { wallId } : {}) },
                {
                    projection: { _id: 0, wallId: 1, bindingRevision: 1 },
                    readConcern: { level: 'majority' }
                }
            )
            .toArray();
    }

    /** Returns all wallId strings — used for lightweight stats lookups. */
    async listWallIds(): Promise<string[]> {
        const walls = await this.raw.find({}).project({ wallId: 1 }).toArray();
        return walls
            .map((wall) => wall.wallId)
            .filter((id): id is string => typeof id === 'string');
    }

    async touchLastSeen(wallId: string): Promise<void> {
        const now = Date.now();
        await this.raw.updateOne(
            { wallId, ...this.supportedSchema },
            { $set: { lastSeen: now, updatedAt: now } }
        );
    }

    /**
     * Update fields on a wall identified by its `wallId` string (not `_id`).
     * Updates the timestamp without advancing the schema.
     * Use for hot-path updates (bind/unbind) where only `wallId` is available.
     */
    async updateByWallId(
        wallId: string,
        fields: Partial<Omit<WallDocument, '_id' | 'id' | 'createdAt' | '_version'>>
    ): Promise<void> {
        await this.raw.updateOne(
            { wallId, ...this.supportedSchema },
            {
                $set: { ...fields, updatedAt: Date.now() }
            }
        );
    }
}
