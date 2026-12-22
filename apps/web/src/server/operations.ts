import { legacyInput } from '@repo/db/collections';
import { operationsCollections, projectLibraryCollections } from '@repo/db/project-library';
import { ObjectId, type Db } from 'mongodb';

import { objectStore } from '../lib/assetStorage';
import { imageTextDetail } from '../lib/jobs/imageTextFailure';
import { localLegacyMedia } from '../lib/jobs/legacyMedia';
import type { JobDocument } from '../lib/jobs/types';
import { classifyMediaError, mediaFailureText } from '../lib/mediaFailure';
import { ASSET_DIR, TMP_DIR } from '../lib/serverVariables';
import { tooLargeReason } from './imageTextPolicy';
import { jobCounts } from './jobCounts';
import { maintenance } from './libraryMaintenance';

export const processingStates = ['queued', 'running', 'completed', 'failed', 'stalled'] as const;
export const jobTypes = [
    'process_image_asset',
    'process_video_asset',
    'process_image_tiles',
    'recognize_image_text'
] as const;
type Options = {
    state?: (typeof processingStates)[number];
    type?: (typeof jobTypes)[number];
    job?: string;
    page: number;
};
/** What reading an image's text came to, in words. */
const OCR_WORDS = { empty: 'No text found', indexed: 'Text read', cached: 'Text already read' };
const oldVideo = (j: JobDocument) =>
    j.type === 'process_video_asset' &&
    !j.nodeId?.startsWith('media:') &&
    ['failed', 'stalled'].includes(j.status);
export function jobDetail(j: JobDocument) {
    if (oldVideo(j))
        return 'Retry with the original upload, or upload the video again if the original is missing.';
    if (j.status === 'stalled') return 'Worker stopped responding';
    if (j.status === 'completed') {
        if (!j.result || !('ocr' in j.result)) return 'Processed';
        // Only the fixed reason is shown. Stored text is never echoed.
        if (j.result.ocr === 'skipped')
            return j.result.reason === tooLargeReason ? 'Skipped: ' + tooLargeReason : 'Skipped';
        return OCR_WORDS[j.result.ocr];
    }
    if (!j.error) return j.status === 'running' ? 'Processing' : 'Waiting for a worker';
    // The image text worker stores one of a fixed set of short reasons.
    if (j.type === 'recognize_image_text') return imageTextDetail(j.error);
    // Child process stderr can contain local paths. Only the classified reason is shown.
    return mediaFailureText(classifyMediaError(j.error)).title;
}
export async function processingPage(db: Db, pool: string, options: Options, admin: boolean) {
    const jobs = operationsCollections<JobDocument>(db).jobs;
    const query = {
        ...(options.job ? { _id: new ObjectId(options.job) } : {}),
        ...(options.type ? { type: options.type } : {})
    };
    const where = { ...query, ...(options.state ? { status: options.state } : {}) };
    const [groups, workers, index, list] = await Promise.all([
        jobCounts(db, query),
        operationsCollections(db)
            .workers.find(
                { seen: { $gt: new Date(Date.now() - 86400000) } },
                { sort: { seen: -1 } }
            )
            .toArray(),
        maintenance(db).findOne({ _id: pool }),
        jobs
            .find(where, { sort: { createdAt: -1, _id: -1 }, skip: options.page * 25, limit: 26 })
            .toArray()
    ]);
    // Name the file each job worked on and its project, for people who may manage processing.
    const assetIdOf = (j: JobDocument) =>
        'assetId' in j.payload && ObjectId.isValid(j.payload.assetId) ? j.payload.assetId : '';
    const urlOf = (j: JobDocument) =>
        j.type === 'process_video_asset' && 'uploadId' in j.payload
            ? j.payload.uploadId + '.mp4'
            : j.type === 'process_image_asset' && 'sourceFilename' in j.payload
              ? j.payload.sourceFilename
              : '';
    const assetIds = admin ? [...new Set(list.map(assetIdOf).filter(Boolean))] : [];
    const urls = admin ? [...new Set(list.map(urlOf).filter(Boolean))] : [];
    type File = { name: string; projectId: string; original: boolean };
    const byId = new Map<string, File>();
    const byUrl = new Map<string, File>();
    if (assetIds.length || urls.length) {
        const rows = projectLibraryCollections(db).assets.find(
            {
                $or: [
                    { _id: { $in: assetIds.map((id) => new ObjectId(id)) } },
                    { url: { $in: urls } }
                ],
                deletedAt: null,
                hidden: { $ne: true }
            },
            { projection: { url: 1, name: 1, projectId: 1, videoOriginal: 1 } }
        );
        for await (const row of rows) {
            const file = {
                name: String(row.name),
                projectId: String(row.projectId ?? ''),
                original: !!row.videoOriginal
            };
            byId.set(String(row._id), file);
            if (row.url) byUrl.set(String(row.url), file);
        }
    }
    const projectIds = [...new Set([...byId.values()].map((f) => f.projectId))].filter((id) =>
        ObjectId.isValid(id)
    );
    const projects = new Map<string, string>();
    if (projectIds.length) {
        const rows = projectLibraryCollections(db).projects.find(
            { _id: { $in: projectIds.map((id) => new ObjectId(id)) } },
            { projection: { name: 1 } }
        );
        for await (const row of rows) projects.set(String(row._id), String(row.name));
    }
    const fileOf = (j: JobDocument) => byId.get(assetIdOf(j)) ?? byUrl.get(urlOf(j));
    return {
        counts: processingStates.map((status) => ({ status, count: groups.get(status) ?? 0 })),
        workers: workers.map((w) => ({
            id: String(w._id),
            host: admin ? String(w.host) : undefined,
            kind: String(w.kind),
            slots: Number(w.slots),
            seen: Number(w.seen),
            live: Number(w.seen) > Date.now() - 35000
        })),
        coverage: {
            done: index?.done ?? 0,
            total: index?.total ?? 0,
            assets: index?.assets ?? 0,
            eligible: index?.eligible ?? 0,
            read: index?.read ?? 0,
            empty: index?.empty ?? 0,
            skipped: index?.skipped ?? 0,
            checked: Number(index?.checked ?? 0),
            error: !!index?.lastError,
            requested: !!index?.requested
        },
        more: list.length > 25,
        jobs: list.slice(0, 25).map((j) => ({
            id: String(j._id),
            type: j.type,
            status: j.status,
            attempts: j.attempts,
            max: j.maxAttempts,
            created: Number(j.createdAt),
            duration: j.startedAt
                ? Math.max(0, Number(j.completedAt ?? Date.now()) - Number(j.startedAt))
                : null,
            file: fileOf(j)?.name,
            project: projects.get(fileOf(j)?.projectId ?? ''),
            reencode:
                admin &&
                j.nodeId === pool &&
                j.type === 'process_video_asset' &&
                j.status === 'completed' &&
                'pooled' in j.payload &&
                !!j.payload.pooled &&
                !!fileOf(j)?.original &&
                !j.payload.reencodeOf,
            detail: jobDetail(j),
            available: workers.some(
                (w) =>
                    w.pool === j.nodeId &&
                    Number(w.seen) > Date.now() - 35000 &&
                    w.kind === (j.type === 'process_image_tiles' ? 'tiles' : 'media')
            )
        }))
    };
}
export async function retryJob(db: Db, id: string) {
    const _id = new ObjectId(id);
    const previous = await operationsCollections<JobDocument>(db).jobs.findOne({ _id });
    let staged: string | undefined;
    if (previous && oldVideo(previous)) {
        const input = legacyInput(previous);
        const target =
            input && !objectStore() && (await localLegacyMedia(ASSET_DIR, TMP_DIR)(input, true));
        if (typeof target !== 'string')
            throw Error(
                'The original video is unavailable. Upload it again in the project’s media.'
            );
        staged = target;
    }
    return db.client.withSession((session) =>
        session.withTransaction(async () => {
            const jobs = operationsCollections<JobDocument>(db).jobs;
            const job = await jobs.findOne(
                { _id, status: { $in: ['failed', 'stalled'] } },
                { session }
            );
            if (!job) throw Error('This job can’t be retried any more. Refresh the list.');
            if (oldVideo(job) !== !!staged) throw Error('Job changed. Refresh and try again.');
            if (job.type === 'process_image_tiles') {
                if (!('assetId' in job.payload))
                    throw Error('The image for this job no longer exists.');
                const reset = await projectLibraryCollections(db).assets.updateOne(
                    {
                        _id: new ObjectId(job.payload.assetId),
                        deepZoomJobId: id,
                        deletedAt: null,
                        'deepZoom.status': { $in: ['processing', 'queued'] }
                    },
                    {
                        $set: { 'deepZoom.status': 'queued', updatedAt: Date.now() },
                        $unset: { mediaFailure: '' }
                    },
                    { session }
                );
                if (!reset.matchedCount) throw Error('The tile source is no longer available.');
            }
            if ('uploadId' in job.payload) {
                // The asset shows processing again; the result sweep settles it either way.
                const url =
                    job.type === 'process_video_asset'
                        ? job.payload.uploadId + '.mp4'
                        : job.payload.sourceFilename;
                await projectLibraryCollections(db).assets.updateMany(
                    { url, deletedAt: null, mediaFailure: { $ne: null } },
                    { $set: { mediaProcessing: true }, $unset: { mediaFailure: '' } },
                    { session }
                );
            }
            const now = new Date();
            const change = await jobs.updateOne(
                { _id, status: job.status },
                {
                    $set: {
                        ...(staged
                            ? {
                                  nodeId: staged,
                                  'payload.pooled': true
                              }
                            : {}),
                        status: 'queued',
                        attempts: 0,
                        runAfter: now,
                        updatedAt: now
                    },
                    $unset: {
                        startedAt: '',
                        completedAt: '',
                        leaseOwner: '',
                        leaseUntil: '',
                        lastHeartbeatAt: '',
                        error: '',
                        result: '',
                        assetStateReconciled: ''
                    }
                },
                { session }
            );
            if (!change.matchedCount) throw Error('Job changed. Refresh and try again.');
            return true;
        })
    );
}
