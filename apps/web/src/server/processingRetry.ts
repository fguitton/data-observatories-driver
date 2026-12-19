import '@tanstack/react-start/server-only';
import type { AssetDocument } from '@repo/db/documents';
import { operationsCollections } from '@repo/db/project-library';
import { ObjectId, type Db } from 'mongodb';

import type { JobDocument } from '~/lib/jobs/types';
import { mayRetryProcessing } from '~/lib/processingRetry';
import type { canEditProject } from '~/server/projectAuthz';

import { retryJob } from './operations';

type Actor = Parameters<typeof canEditProject>[0];
type Failed = Pick<AssetDocument, 'createdBy' | 'projectId' | 'mediaFailure'>;

/** The failed job behind an asset's stored failure, or null when none is retryable. */
export async function failedJobOf(db: Db, asset: Failed): Promise<string | null> {
    const id = asset.mediaFailure?.jobId;
    if (!id || !ObjectId.isValid(id)) return null;
    const job = await operationsCollections<JobDocument>(db).jobs.findOne(
        { _id: new ObjectId(id), status: { $in: ['failed', 'stalled'] } },
        { projection: { _id: 1 } }
    );
    return job ? String(job._id) : null;
}

/**
 * Queues an asset's failed processing again, after `mayRetryProcessing`. `editsProject` is
 * `canEditProject`.
 */
export async function retryAssetProcessing(
    db: Db,
    actor: Actor,
    asset: Failed,
    editsProject: typeof canEditProject
) {
    const edits = await editsProject(actor, asset.projectId);
    if (!mayRetryProcessing(actor, asset.createdBy, edits)) return 'forbidden' as const;
    const job = await failedJobOf(db, asset);
    if (!job) return 'none' as const;
    await retryJob(db, job);
    return job;
}
