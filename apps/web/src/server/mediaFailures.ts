import '@tanstack/react-start/server-only';
import { operationsCollections, projectLibraryCollections } from '@repo/db/project-library';
import type { MediaFailure } from '@repo/db/schema';
import { ObjectId, type Db, type Document } from 'mongodb';

import type { JobDocument } from '~/lib/jobs/types';
import { classifyMediaError } from '~/lib/mediaFailure';

const failed = { status: { $in: ['failed', 'stalled'] as JobDocument['status'][] } };

/**
 * One-way migration (AUT-54): failures stored as `mediaFailed: true` or as a deep-zoom `failed`
 * status with free text become `mediaFailure`, classified from the job that failed. With no job
 * left the reason is unknown, and the person can retry. Returns how many assets changed.
 */
export async function recordMediaFailures(db: Db) {
    const assets = projectLibraryCollections(db).assets;
    const jobs = operationsCollections<JobDocument>(db).jobs;
    let changed = 0;
    for await (const asset of assets.find(
        { $or: [{ mediaFailed: { $exists: true } }, { 'deepZoom.status': 'failed' }] },
        { projection: { url: 1, mediaFailed: 1, deepZoom: 1, deepZoomJobId: 1 } }
    )) {
        const tiled = asset.deepZoom?.status === 'failed';
        const job = tiled
            ? ObjectId.isValid(asset.deepZoomJobId)
                ? await jobs.findOne({ _id: new ObjectId(asset.deepZoomJobId), ...failed })
                : null
            : asset.mediaFailed === true
              ? await jobs.findOne(
                    {
                        ...failed,
                        $or: [
                            { type: 'process_image_asset', 'payload.sourceFilename': asset.url },
                            {
                                type: 'process_video_asset',
                                'payload.uploadId': String(asset.url).replace(/\.mp4$/, '')
                            }
                        ]
                    },
                    { sort: { createdAt: -1 } }
                )
              : null;
        const mediaFailure: MediaFailure = {
            code: !job
                ? 'unknown'
                : job.status === 'stalled'
                  ? 'worker-interrupted'
                  : classifyMediaError(job.error),
            jobId: job ? String(job._id) : null,
            at: Date.now()
        };
        const update: Document = { $unset: { mediaFailed: '' } };
        if (tiled) {
            update.$set = { mediaFailure, 'deepZoom.status': 'queued' };
            update.$unset['deepZoom.error'] = '';
        } else if (asset.mediaFailed === true) update.$set = { mediaFailure };
        const result = await assets.updateOne(
            {
                _id: asset._id,
                mediaFailed: asset.mediaFailed ?? { $exists: false },
                'deepZoom.status': asset.deepZoom?.status ?? { $exists: false }
            },
            update
        );
        changed += result.modifiedCount;
    }
    return changed;
}
