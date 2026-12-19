import { operationsCollections, projectLibraryCollections } from '@repo/db/project-library';
import type { Db } from 'mongodb';

import { assetReader } from '../assetStorage';
import { classifyMediaError, type MediaFailure } from '../mediaFailure';
import type { JobDocument } from './types';

/** Why a processing job that did not complete failed, as its asset stores it (AUT-54). */
export const jobFailure = (job: {
    _id: unknown;
    status: string;
    error?: string | null;
}): MediaFailure => ({
    code:
        job.status === 'stalled'
            ? 'worker-interrupted'
            : job.status === 'failed'
              ? classifyMediaError(job.error)
              : 'unknown',
    jobId: String(job._id),
    at: Date.now()
});

// The job and the upload can finish in either order. Persist the result on
// the asset even if the process disappears between those two writes.
export async function reconcileMedia(db: Db, pools: string[], directory: string) {
    const jobs = operationsCollections<JobDocument>(db).jobs;
    const cursor = jobs.find(
        {
            nodeId: { $in: pools },
            type: { $in: ['process_image_asset', 'process_video_asset'] },
            status: { $in: ['completed', 'failed', 'stalled'] },
            assetStateReconciled: { $ne: true },
            $or: [
                { assetStateRetryAt: { $exists: false } },
                { assetStateRetryAt: { $lte: new Date() } }
            ]
        },
        { sort: { completedAt: 1 }, limit: 100 }
    );
    for await (const job of cursor) {
        const p = job.payload;
        if (!('uploadId' in p)) continue;
        const video = job.type === 'process_video_asset';
        const url = video ? p.uploadId + '.mp4' : p.sourceFilename;
        const assets = projectLibraryCollections(db).assets;
        const filter = { url, deletedAt: null };
        // An upload whose row is not there yet backs off so it cannot occupy the
        // entire sweep and starve later successful uploads.
        const expired = Number(job.completedAt) < Date.now() - 86400000;
        const acknowledge = (matched: boolean) =>
            jobs.updateOne(
                { _id: job._id, status: job.status },
                matched || expired
                    ? { $set: { assetStateReconciled: true }, $unset: { assetStateRetryAt: '' } }
                    : { $set: { assetStateRetryAt: new Date(Date.now() + 30000) } }
            );
        const size =
            video && job.status === 'completed'
                ? await assetReader(directory).size(url)
                : undefined;
        // Treat a missing output as transient until the reconciliation window
        // ends. Never acknowledge an expired missing output as playable.
        if (job.status !== 'completed' || (video && !size && expired)) {
            // Only a terminal attempt can fail an asynchronous upload. The job can
            // finish before the upload handler inserts the corresponding row.
            const result = await assets.updateOne(
                { ...filter, mediaProcessing: true },
                {
                    $set: { mediaFailure: jobFailure(job) },
                    $unset: { mediaProgress: '', mediaProcessing: '' }
                }
            );
            // A blocking upload stores this failure on the row it creates.
            const stored =
                result.matchedCount > 0 ||
                (await assets.findOne(
                    { ...filter, 'mediaFailure.jobId': String(job._id) },
                    { projection: { _id: 1 } }
                ));
            await acknowledge(Boolean(stored));
            continue;
        }
        const result = job.result;
        if (video && !size) {
            // Completion alone cannot expose a missing or empty output.
            await acknowledge(false);
            continue;
        }
        const fields = {
            ...(result && 'blurhash' in result && result.blurhash
                ? { blurhash: result.blurhash }
                : {}),
            ...(result && 'sizes' in result && result.sizes?.length ? { sizes: result.sizes } : {}),
            ...(video && result && 'duration' in result && result.duration
                ? { duration: result.duration }
                : {}),
            ...(result && 'previewFilename' in result && result.previewFilename
                ? { previewUrl: result.previewFilename }
                : {}),
            ...(size != null ? { size } : {})
        };
        // A late result may also complete an upload from before the indexer existed.
        const updated = await assets.updateOne(
            {
                ...filter,
                $or: [
                    { mediaProcessing: true },
                    { mediaFailure: { $ne: null } },
                    ...Object.entries(fields).map(([key, value]) => ({ [key]: { $ne: value } }))
                ]
            },
            {
                ...(Object.keys(fields).length ? { $set: fields } : {}),
                $unset: {
                    mediaProgress: '',
                    mediaProcessing: '',
                    mediaFailure: '',
                    mediaIndex: '',
                    mediaIndexOwner: '',
                    mediaRetryAt: ''
                }
            }
        );
        const matched =
            updated.matchedCount || (await assets.findOne(filter, { projection: { _id: 1 } }));
        await acknowledge(Boolean(matched));
    }
}
