import '@tanstack/react-start/server-only';
import { isDeepStrictEqual } from 'node:util';

import type { ClientSession, Db, Document, FindOptions, ObjectId } from 'mongodb';
import { ObjectId as OID } from 'mongodb';

import type { AuditLogDocument, AuditResourceType } from '../documents';
import { type MigrationMap, type PublicDoc, toEpoch, BaseCollection } from './_base';

type AuditOutcome = AuditLogDocument['outcome'];

export interface AuditQueryCursor {
    createdAt: number;
    id: string;
}

export interface AuditProjectQueryInput {
    projectId: string;
    limit?: number;
    cursor?: AuditQueryCursor | null;
    outcomes?: AuditOutcome[];
    actions?: string[];
    actorIds?: string[];
    resourceTypes?: AuditResourceType[];
    reasonCodes?: string[];
    operation?: string;
    surface?: NonNullable<NonNullable<AuditLogDocument['executionContext']>['surface']>;
    fromCreatedAt?: number;
    toCreatedAt?: number;
}

export interface AuditProjectQueryResult {
    items: PublicDoc<AuditLogDocument>[];
    nextCursor: AuditQueryCursor | null;
}

export interface AuditGlobalQueryInput {
    projectId?: string | null;
    limit?: number;
    cursor?: AuditQueryCursor | null;
    outcomes?: AuditOutcome[];
    actions?: string[];
    actorIds?: string[];
    resourceTypes?: AuditResourceType[];
    reasonCodes?: string[];
    operation?: string;
    surface?: NonNullable<NonNullable<AuditLogDocument['executionContext']>['surface']>;
    fromCreatedAt?: number;
    toCreatedAt?: number;
}

/** The 90-day expiry index audits once had; the index setup removes it (decision 62). */
const EXPIRY_INDEX = 'audits_expireAt_ttl';

export class AuditsCollection extends BaseCollection<AuditLogDocument> {
    readonly collectionName = 'audits';
    readonly currentVersion = 2;
    private indexesReady: Promise<void> | null = null;

    protected readonly migrations: MigrationMap = {
        0: (doc) => ({
            ...doc,
            createdAt: toEpoch(doc.createdAt ?? Date.now())
        }),
        // v2 added optional audit context. Historical entries have no context to invent.
        1: (doc) => doc
    };

    async expiryPlan() {
        const indexes = await this.raw
            .listIndexes()
            .toArray()
            .catch((e: unknown) => {
                if ((e as { code?: number }).code === 26) return [];
                throw e;
            });
        const failures: string[] = [];
        let retire = false;
        for (const index of indexes) {
            if (index.name === EXPIRY_INDEX) {
                if (
                    !isDeepStrictEqual(index.key, { expireAt: 1 }) ||
                    index.expireAfterSeconds !== 0 ||
                    index.partialFilterExpression ||
                    index.sparse ||
                    index.unique ||
                    index.collation
                )
                    failures.push('Unexpected audit expiry index ' + index.name);
                else retire = true;
            } else if (index.expireAfterSeconds !== undefined)
                failures.push('Review custom audit expiry index ' + index.name);
        }
        return { retire, failures };
    }

    async retireExpiry() {
        const plan = await this.expiryPlan();
        if (plan.failures.length) throw Error(plan.failures.join('\n'));
        if (plan.retire)
            await this.raw.dropIndex(EXPIRY_INDEX).catch((error: unknown) => {
                if ((error as { code?: number }).code !== 27) throw error;
            });
    }

    constructor(db: Db) {
        super(db.collection('audits'));
    }

    private ensureIndexes(): Promise<void> {
        if (!this.indexesReady) {
            this.indexesReady = this.raw
                .createIndexes([
                    {
                        key: { projectId: 1, createdAt: -1, _id: -1 },
                        name: 'audits_project_createdAt_desc'
                    },
                    {
                        key: { projectId: 1, action: 1, createdAt: -1 },
                        name: 'audits_project_action_createdAt_desc'
                    },
                    {
                        key: { projectId: 1, outcome: 1, createdAt: -1 },
                        name: 'audits_project_outcome_createdAt_desc'
                    },
                    {
                        key: { projectId: 1, resourceType: 1, createdAt: -1 },
                        name: 'audits_project_resourceType_createdAt_desc'
                    },
                    {
                        key: { projectId: 1, 'executionContext.operation': 1, createdAt: -1 },
                        name: 'audits_project_operation_createdAt_desc'
                    },
                    {
                        key: { createdAt: -1, _id: -1 },
                        name: 'audits_createdAt_desc'
                    },
                    {
                        key: { outcome: 1, createdAt: -1 },
                        name: 'audits_outcome_createdAt_desc'
                    },
                    {
                        key: { resourceType: 1, createdAt: -1 },
                        name: 'audits_resourceType_createdAt_desc'
                    },
                    {
                        key: { 'executionContext.surface': 1, createdAt: -1 },
                        name: 'audits_surface_createdAt_desc'
                    }
                ])
                // Audits keep their whole history (decision 62): no entry expires. The expiry
                // index an earlier setup created goes, so stored entries stop expiring too.
                .then(() => this.retireExpiry())
                .catch((error) => {
                    this.indexesReady = null;
                    throw error;
                });
        }
        return this.indexesReady;
    }

    protected fromDB(doc: Document): AuditLogDocument {
        const base = super.fromDB(doc) as unknown as AuditLogDocument & { projectId: unknown };
        return {
            ...base,
            projectId: base.projectId ? String(base.projectId) : null
        };
    }

    /** Personal Git feedback. Never return the audit document or token identifier. */
    async lastGitRefusal(project: string, email: string) {
        await this.ensureIndexes();
        const row = await this.raw.findOne(
            {
                projectId: new OID(project),
                actorId: 'user:' + email.toLowerCase(),
                action: 'workspace.git',
                reasonCode: 'GIT_REF_REFUSED',
                createdAt: { $gte: Date.now() - 86400000 }
            },
            {
                sort: { createdAt: -1, _id: -1 },
                projection: {
                    createdAt: 1,
                    'executionContext.details.branch': 1,
                    'executionContext.details.advice': 1
                }
            }
        );
        const details = row?.executionContext?.details;
        return row && typeof details?.advice === 'string'
            ? {
                  createdAt: row.createdAt,
                  branch: typeof details.branch === 'string' ? details.branch : '',
                  advice: details.advice
              }
            : null;
    }
    async findByProject(
        projectId: string | ObjectId,
        options?: FindOptions
    ): Promise<PublicDoc<AuditLogDocument>[]> {
        await this.ensureIndexes();
        // Read without the base class's schema writeback: the application never changes an entry.
        const docs = await this.raw.find({ projectId: new OID(projectId) }, options).toArray();
        return docs.map((doc) => this.expose(this.fromDB(doc)));
    }

    async queryByProject(input: AuditProjectQueryInput): Promise<AuditProjectQueryResult> {
        await this.ensureIndexes();

        const limit = Math.max(1, Math.min(input.limit ?? 100, 250));
        const filter: Document = {
            projectId: new OID(input.projectId)
        };

        if (input.outcomes && input.outcomes.length > 0) {
            filter.outcome = { $in: input.outcomes };
        }
        if (input.actions && input.actions.length > 0) {
            filter.action = { $in: input.actions };
        }
        if (input.actorIds && input.actorIds.length > 0) {
            filter.actorId = { $in: input.actorIds };
        }
        if (input.resourceTypes && input.resourceTypes.length > 0) {
            filter.resourceType = { $in: input.resourceTypes };
        }
        if (input.reasonCodes && input.reasonCodes.length > 0) {
            filter.reasonCode = { $in: input.reasonCodes };
        }
        if (input.operation && input.operation.trim().length > 0) {
            filter['executionContext.operation'] = input.operation.trim();
        }
        if (input.surface) {
            filter['executionContext.surface'] = input.surface;
        }
        if (input.fromCreatedAt || input.toCreatedAt) {
            filter.createdAt = {
                ...(input.fromCreatedAt ? { $gte: input.fromCreatedAt } : {}),
                ...(input.toCreatedAt ? { $lte: input.toCreatedAt } : {})
            };
        }

        if (input.cursor?.createdAt && input.cursor?.id) {
            const cursorCreatedAt = input.cursor.createdAt;
            const cursorId = new OID(input.cursor.id);
            filter.$or = [
                { createdAt: { $lt: cursorCreatedAt } },
                { createdAt: cursorCreatedAt, _id: { $lt: cursorId } }
            ];
        }

        const docs = await this.raw
            .find(filter, { sort: { createdAt: -1, _id: -1 }, limit: limit + 1 })
            .toArray();

        const hasMore = docs.length > limit;
        const pageDocs = hasMore ? docs.slice(0, limit) : docs;
        const items = pageDocs.map((doc) => this.expose(this.fromDB(doc)));
        const next = pageDocs[pageDocs.length - 1];

        return {
            items,
            nextCursor:
                hasMore && next
                    ? {
                          createdAt: Number(next.createdAt ?? 0),
                          id: String(next._id)
                      }
                    : null
        };
    }

    async queryGlobal(input: AuditGlobalQueryInput): Promise<AuditProjectQueryResult> {
        await this.ensureIndexes();

        const limit = Math.max(1, Math.min(input.limit ?? 100, 250));
        const filter: Document = {};

        if (input.projectId) {
            filter.projectId = new OID(input.projectId);
        }
        if (input.outcomes && input.outcomes.length > 0) {
            filter.outcome = { $in: input.outcomes };
        }
        if (input.actions && input.actions.length > 0) {
            filter.action = { $in: input.actions };
        }
        if (input.actorIds && input.actorIds.length > 0) {
            filter.actorId = { $in: input.actorIds };
        }
        if (input.resourceTypes && input.resourceTypes.length > 0) {
            filter.resourceType = { $in: input.resourceTypes };
        }
        if (input.reasonCodes && input.reasonCodes.length > 0) {
            filter.reasonCode = { $in: input.reasonCodes };
        }
        if (input.operation && input.operation.trim().length > 0) {
            filter['executionContext.operation'] = input.operation.trim();
        }
        if (input.surface) {
            filter['executionContext.surface'] = input.surface;
        }
        if (input.fromCreatedAt || input.toCreatedAt) {
            filter.createdAt = {
                ...(input.fromCreatedAt ? { $gte: input.fromCreatedAt } : {}),
                ...(input.toCreatedAt ? { $lte: input.toCreatedAt } : {})
            };
        }

        if (input.cursor?.createdAt && input.cursor?.id) {
            const cursorCreatedAt = input.cursor.createdAt;
            const cursorId = new OID(input.cursor.id);
            filter.$or = [
                { createdAt: { $lt: cursorCreatedAt } },
                { createdAt: cursorCreatedAt, _id: { $lt: cursorId } }
            ];
        }

        const docs = await this.raw
            .find(filter, { sort: { createdAt: -1, _id: -1 }, limit: limit + 1 })
            .toArray();

        const hasMore = docs.length > limit;
        const pageDocs = hasMore ? docs.slice(0, limit) : docs;
        const items = pageDocs.map((doc) => this.expose(this.fromDB(doc)));
        const next = pageDocs[pageDocs.length - 1];

        return {
            items,
            nextCursor:
                hasMore && next
                    ? {
                          createdAt: Number(next.createdAt ?? 0),
                          id: String(next._id)
                      }
                    : null
        };
    }

    /**
     * Audit logs are append-only (OPS-44): the application inserts and reads them, and only the
     * installation upgrade rewrites older schema markers. `repo/no-audit-mutation` keeps it so.
     * Override insert to skip the `updatedAt` stamp that the base would add.
     */
    async insertLog(
        data: Omit<AuditLogDocument, '_id' | 'id' | 'createdAt' | '_version'>,
        session?: ClientSession
    ): Promise<PublicDoc<AuditLogDocument>> {
        await this.ensureIndexes();
        const doc = {
            _id: new OID(),
            createdAt: Date.now(),
            _version: this.currentVersion,
            ...data,
            projectId: data.projectId ? new OID(data.projectId) : null
        };
        await this.raw.insertOne(doc, { session });
        return this.expose(this.fromDB(doc));
    }
}
