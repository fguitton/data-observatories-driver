import {
    authMiddleware,
    requirePermission,
    operatorMiddleware
} from '@repo/auth/tanstack/middleware';
import { db } from '@repo/db';
import { hasPermission } from '@repo/db/permissions';
import { createServerFn } from '@tanstack/react-start';

import { mediaPool } from '~/lib/jobs/mediaPool';
import { libraryId, reportOptions } from '~/lib/projectLibrary';
import { z } from '~/lib/zod';

import { logAudit } from './audit';
import { auditFailureSignal, clearAuditFailures } from './auditFailures';
import { collections, dbCol } from './collections';
import { reportPage, operationHistory, recentActivity } from './governance';
import { maintenance } from './libraryMaintenance';
import { processingPage, processingStates, jobTypes, retryJob } from './operations';
import { retryAssetProcessing } from './processingRetry';
import { actorFromAuthContext, canEditProject } from './projectAuthz';

export const $report = createServerFn({ method: 'POST' })
    .middleware([operatorMiddleware])
    .validator(reportOptions)
    .handler(({ context, data }) => reportPage(db, context.user, data));
export const $history = createServerFn({ method: 'POST' })
    .middleware([operatorMiddleware])
    .handler(() => operationHistory(db));
export const $timeline = createServerFn({ method: 'POST' })
    .middleware([operatorMiddleware])
    .validator(libraryId)
    .handler(({ context, data }) => recentActivity(db, data, context.user));
export const $processing = createServerFn({ method: 'POST' })
    .middleware([requirePermission('processing.view')])
    .validator(
        z.object({
            job: libraryId.optional(),
            page: z.number().int().min(0).max(100000),
            type: z.enum(jobTypes).optional(),
            state: z.enum(processingStates).optional()
        })
    )
    .handler(async ({ data, context }) =>
        processingPage(
            db,
            await mediaPool(),
            data,
            hasPermission(context.user, 'processing.manage')
        )
    );
export const $storageReport = createServerFn({ method: 'GET' })
    .middleware([requirePermission('processing.view')])
    .handler(async () => {
        const { storageReport } = await import('./storageIntegrity');
        const { objectStore } = await import('../lib/assetStorage');
        return storageReport(db, objectStore());
    });

export const $verifyStorage = createServerFn({ method: 'POST' })
    .middleware([requirePermission('processing.manage')])
    .validator(z.object({ thorough: z.boolean() }))
    .handler(async ({ context, data }) => {
        const { beginStorageScan } = await import('./storageIntegrity');
        const { objectStore } = await import('../lib/assetStorage');
        const store = objectStore();
        if (!store) throw Error('Shared storage is not configured.');
        const scan = await beginStorageScan(db, store, data.thorough);
        if (!scan) return false;
        await logAudit({
            action: 'MEDIA_STORAGE_VERIFY',
            actorId: context.user.email,
            authContext: context.authContext
        });
        return true;
    });
export const $reencodeVideo = createServerFn({ method: 'POST' })
    .middleware([requirePermission('processing.manage')])
    .validator(libraryId)
    .handler(async ({ data, context }) => {
        const { reencodeVideo } = await import('../lib/jobs/reencodeVideo');
        return reencodeVideo(data, context.user.email, (asset, session) =>
            logAudit(
                {
                    action: 'MEDIA_VIDEO_REENCODE',
                    actorId: context.user.email,
                    resourceId: asset,
                    authContext: context.authContext,
                    changes: { originalJob: data }
                },
                session
            )
        );
    });
export const $retryJob = createServerFn({ method: 'POST' })
    .middleware([requirePermission('processing.manage')])
    .validator(libraryId)
    .handler(async ({ data, context }) => {
        await retryJob(db, data);
        await logAudit({
            action: 'MEDIA_JOB_RETRY',
            resourceId: data,
            actorId: context.user.email,
            authContext: context.authContext
        });
        return true;
    });
/** Retries an asset's failed processing from Media: its uploader, Operators and Administrators. */
export const $retryAssetProcessing = createServerFn({ method: 'POST' })
    .middleware([authMiddleware])
    .validator(z.object({ id: libraryId }))
    .handler(async ({ data, context }) => {
        const asset = await dbCol.assets.findById(data.id);
        const actor = actorFromAuthContext(context.authContext);
        if (!asset || asset.deletedAt || !actor) throw Error('Asset not found');
        const job = await retryAssetProcessing(db, actor, asset, canEditProject);
        if (job === 'forbidden') {
            await logAudit({
                action: 'MEDIA_JOB_RETRY',
                outcome: 'denied',
                resourceId: data.id,
                actorId: actor.email,
                authContext: context.authContext
            });
            throw Error('Only its uploader or an Operator can retry this.');
        }
        if (job === 'none') throw Error('This file has no failed processing to retry.');
        await logAudit({
            action: 'MEDIA_JOB_RETRY',
            resourceId: job,
            actorId: actor.email,
            authContext: context.authContext,
            changes: { asset: data.id }
        });
        return true;
    });
export const $refreshIndex = createServerFn({ method: 'POST' })
    .middleware([requirePermission('processing.manage')])
    .handler(async ({ context }) => {
        await maintenance(db).updateOne(
            { _id: await mediaPool() },
            { $set: { requested: new Date() } },
            { upsert: true }
        );
        await logAudit({
            action: 'LIBRARY_INDEX_REFRESH',
            actorId: context.user.email,
            authContext: context.authContext
        });
        return true;
    });

export const $captureProjects = createServerFn({ method: 'GET' })
    .middleware([requirePermission('processing.manage')])
    .handler(async () =>
        (
            await dbCol.projects.find(
                {
                    deletedAt: { $exists: false },
                    'stages.publishedCommitId': { $type: ['objectId', 'string'] }
                },
                { sort: { name: 1 } }
            )
        )
            .filter(
                (p) =>
                    !p.customRenderUrl && p.stages.some((s) => !s.archivedAt && s.publishedCommitId)
            )
            .map((p) => ({ id: p.id, name: p.name }))
    );

export const $refreshPublishedStills = createServerFn({ method: 'POST' })
    .middleware([requirePermission('processing.manage')])
    .validator(z.string().regex(/^[a-f0-9]{24}$/))
    .handler(async ({ data, context }) => {
        const project = await dbCol.projects.findById(data);
        if (!project || project.deletedAt) throw Error('Project unavailable');
        const commits = project.stages.flatMap((s) =>
            !s.archivedAt && s.publishedCommitId ? [s.publishedCommitId] : []
        );
        const { queue } = await import('./capture/queue');
        const changed = await queue(collections.captures).refreshPublished(data, commits);
        await logAudit({
            action: 'MEDIA_JOB_RETRY',
            resourceId: data,
            actorId: context.user.email,
            authContext: context.authContext,
            changes: { publishedStills: changed }
        });
        return changed;
    });

export const $retryCapture = createServerFn({ method: 'POST' })
    .middleware([requirePermission('processing.manage')])
    .validator(z.string().regex(/^[0-9a-f]{64}$/))
    .handler(async ({ context, data }) => {
        const { queue } = await import('./capture/queue');
        const retried = await queue(collections.captures).retry(data);
        if (retried)
            await logAudit({
                action: 'MEDIA_JOB_RETRY',
                resourceId: data,
                actorId: context.user.email,
                authContext: context.authContext
            });
        return retried;
    });

export const $programHealth = createServerFn({ method: 'GET' })
    .middleware([operatorMiddleware])
    .handler(async () => (await import('./workspace/health')).programHealth());

/** Content's part of Needs attention (OPS-13): failed media and Trash, for Operations staff. */
export const $contentAttention = createServerFn({ method: 'GET' })
    .middleware([operatorMiddleware])
    .handler(async () => (await import('./attention')).contentSignals(db));

/** Audit entries that could not be written (OPS-44): for those who may read the audit log. */
export const $auditAttention = createServerFn({ method: 'GET' })
    .middleware([requirePermission('audit.view')])
    .handler(() => auditFailureSignal(collections.auditFailures));
/** Clear the lost audit entries someone has seen, and record who cleared them. */
export const $clearAuditFailures = createServerFn({ method: 'POST' })
    .middleware([requirePermission('audit.view')])
    .validator(z.object({ count: z.number().int().min(1) }))
    .handler(async ({ data, context }) => {
        const cleared = await clearAuditFailures(collections.auditFailures, data.count);
        if (!cleared) return false;
        await logAudit({
            action: 'AUDIT_FAILURES_CLEARED',
            actorId: context.user.email,
            authContext: context.authContext,
            changes: { count: cleared.count, since: cleared.since, last: cleared.last }
        });
        return true;
    });

/** A bounded administrative view. Never send input payloads or guest state. */
export const $programRuns = createServerFn({ method: 'GET' })
    .middleware([operatorMiddleware])
    .handler(async ({ context }) => {
        if (!(await import('./workspace/runAccess')).runsProjectCode(context.authContext))
            return null;
        const { routing } = await import('./workspace/routing');
        const rows = await collections.workspace.runs
            .aggregate<{
                project: string;
                name: string;
                kind: string;
                state: string;
                node?: string;
                at?: number;
                restarts: number;
            }>([
                {
                    $match: {
                        project: { $exists: true },
                        $or: [
                            { gaveUpAt: { $type: 'date' } },
                            { error: true },
                            { disconnected: true },
                            { paused: true },
                            { $expr: { $gt: ['$until', '$$NOW'] } }
                        ]
                    }
                },
                { $sort: { gaveUpAt: -1, error: -1, disconnected: -1, claimed: -1 } },
                { $limit: 100 },
                {
                    $project: {
                        _id: 0,
                        project: 1,
                        node: '$workerNode',
                        restarts: { $ifNull: ['$recoveries', 0] },
                        kind: {
                            $cond: [
                                { $eq: [{ $substrCP: ['$_id', 0, 6] }, 'input:'] },
                                'input',
                                { $arrayElemAt: [{ $split: ['$_id', ':'] }, 1] }
                            ]
                        },
                        name: { $arrayElemAt: [{ $split: ['$_id', ':'] }, 2] },
                        state: {
                            $switch: {
                                branches: [
                                    { case: '$paused', then: 'Paused' },
                                    { case: '$gaveUpAt', then: 'Retries stopped' },
                                    { case: '$error', then: 'Retrying' },
                                    { case: '$disconnected', then: 'Last known data' }
                                ],
                                default: 'Active lease'
                            }
                        },
                        at: {
                            $toLong: {
                                $cond: [
                                    { $eq: [{ $substrCP: ['$_id', 0, 6] }, 'input:'] },
                                    '$inputAt',
                                    { $ifNull: ['$checkpointAt', '$updated'] }
                                ]
                            }
                        }
                    }
                }
            ])
            .toArray();
        return { rows, gateways: routing.capacity() };
    });
