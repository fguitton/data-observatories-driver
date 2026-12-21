import { ObjectId, type Db, type Document } from 'mongodb';

import { classifyMediaError } from '../mediaError';
import { ImageDeepZoomAsset, mediaFailureCodes, type MediaFailure } from '../schema';
import { schemaRange } from './_base';

const failed = { status: { $in: ['failed', 'stalled'] } };
const legacy = { $or: [{ mediaFailed: { $exists: true } }, { 'deepZoom.status': 'failed' }] };
export async function inspectMedia(db: Db, failures: string[]) {
    for await (const row of db
        .collection('assets')
        .find({ deepZoom: { $ne: null } }, { projection: { deepZoom: 1 } })) {
        const zoom = row.deepZoom;
        if (
            !ImageDeepZoomAsset.safeParse(
                zoom.status === 'failed' ? { ...zoom, status: 'queued' } : zoom
            ).success
        )
            failures.push('Unsupported Deep Zoom schema on ' + String(row._id));
    }
    let pending = 0;
    for await (const row of db
        .collection('assets')
        .find(
            { $or: [...legacy.$or, { mediaFailure: { $exists: true } }] },
            { projection: { mediaFailed: 1, mediaFailure: 1, 'deepZoom.status': 1 } }
        )) {
        if (Object.hasOwn(row, 'mediaFailed') || row.deepZoom?.status === 'failed') pending++;
        if (row.mediaFailed != null && typeof row.mediaFailed !== 'boolean')
            failures.push('Review invalid legacy failure on asset ' + String(row._id));
        const failure = row.mediaFailure;
        if (
            failure != null &&
            (!mediaFailureCodes.includes(failure.code) ||
                !Number.isSafeInteger(failure.at) ||
                failure.at < 0 ||
                (failure.jobId !== null &&
                    (typeof failure.jobId !== 'string' || !ObjectId.isValid(failure.jobId))))
        )
            failures.push('Invalid media failure on asset ' + String(row._id));
    }
    return pending;
}
/**
 * One-way migration (AUT-54): failures stored as `mediaFailed: true` or as a deep-zoom `failed`
 * status with free text become `mediaFailure`, classified from the job that failed. With no job
 * left the reason is unknown, and the person can retry. Returns how many assets changed.
 */
export async function recordMediaFailures(db: Db) {
    const assets = db.collection('assets');
    const jobs = db.collection('jobs');
    let changed = 0;
    for await (const asset of assets.find(legacy, {
        projection: { url: 1, mediaFailure: 1, mediaFailed: 1, deepZoom: 1, deepZoomJobId: 1 }
    })) {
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
                  : classifyMediaError(typeof job.error === 'string' ? job.error : undefined),
            jobId: job ? String(job._id) : null,
            at: Date.now()
        };
        const failure = asset.mediaFailure ?? mediaFailure;
        const update: Document = { $unset: { mediaFailed: '' } };
        if (tiled) {
            update.$set = { mediaFailure: failure, 'deepZoom.status': 'queued' };
            update.$unset['deepZoom.error'] = '';
        } else if (asset.mediaFailed === true) update.$set = { mediaFailure: failure };
        const result = await assets.updateOne(
            {
                _id: asset._id,
                $and: [schemaRange('_version', 2)],
                ...(tiled ? { 'deepZoom.schemaVersion': 1 } : {}),
                mediaFailure: asset.mediaFailure ?? null,
                mediaFailed: Object.hasOwn(asset, 'mediaFailed')
                    ? asset.mediaFailed
                    : { $exists: false },
                'deepZoom.status': asset.deepZoom?.status ?? { $exists: false }
            },
            update
        );
        changed += result.modifiedCount;
    }
    return changed;
}
