import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { legacyInput } from '@repo/db/collections';
import { operationsCollections, projectLibraryCollections } from '@repo/db/project-library';
import type { Db, WithId, Document } from 'mongodb';

import { assetKey, videoKey, type ObjectStore } from '../lib/assetStorage';
import { inspectVideo } from './legacySource';

export async function posterFrame(path: string) {
    const { stdout } = await promisify(execFile)(
        process.env.FFMPEG_PATH || 'ffmpeg',
        [
            '-nostdin',
            '-v',
            'error',
            '-i',
            path,
            '-frames:v',
            '1',
            '-f',
            'image2pipe',
            '-c:v',
            'mjpeg',
            'pipe:1'
        ],
        { encoding: 'buffer', timeout: 30000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }
    );
    if (!stdout.length) throw Error('No poster frame');
    return stdout;
}

// A drained legacy job may have failed before creating its MP4. Retain the verified
// raw object and requeue the same job so a restart cannot create a second attempt.
export async function recoverVideo(
    db: Db,
    asset: WithId<Document>,
    tmp: string,
    store: ObjectStore,
    apply: boolean,
    regular: (path: string) => Promise<boolean>,
    copy: (key: string, data: Blob) => Promise<void>,
    check: () => Promise<void>
) {
    if (asset.mediaIndex || asset.deletedAt) throw Error('Restore the protected video');
    const { assets, commits } = projectLibraryCollections(db);
    const jobs = operationsCollections(db).jobs;
    const uploadId = asset.url.slice(0, -4);
    const job = await jobs.findOne(
        { type: 'process_video_asset', 'payload.uploadId': uploadId },
        { sort: { createdAt: -1 } }
    );
    const nodeId = 'media:' + createHash('sha256').update(store.namespace).digest('hex');
    const resumed =
        job?.nodeId === nodeId &&
        job.status === 'queued' &&
        job.payload.pooled &&
        asset.mediaProcessing;
    const input =
        job && legacyInput(resumed ? { ...job, payload: { ...job.payload, pooled: false } } : job);
    if (!input || !job || input.url !== asset.url || !(await regular(join(tmp, input.name)))) {
        if (
            !(asset.mediaFailed === true || asset.mediaFailure) ||
            asset.public ||
            asset.mediaProcessing ||
            (await commits.findOne(
                { 'content.slides.layers.url': { $in: [asset.url, '/api/assets/' + asset.url] } },
                { projection: { _id: 1 } }
            ))
        )
            throw Error('Restore the video or its original worker input');
        if (apply)
            await assets.updateOne(
                { _id: asset._id, url: asset.url },
                {
                    $set: {
                        mediaFailure: {
                            code: 'source-missing',
                            jobId: job ? String(job._id) : null,
                            at: Date.now()
                        }
                    },
                    $unset: { mediaFailed: '' }
                }
            );
        return 'unavailable';
    }
    if (!resumed && !['failed', 'stalled', 'completed'].includes(job.status))
        throw Error('Drain the original video job');
    const path = join(tmp, input.name);
    await inspectVideo(path);
    const body = Bun.file(path);
    if ((await store.size(assetKey(asset.url))) !== null)
        throw Error('Existing destination video requires review');
    await copy(videoKey(input.name), body);
    await check();
    if (apply && !resumed) {
        await db.client.withSession((session) =>
            session.withTransaction(
                async () => {
                    const changed = await jobs.updateOne(
                        {
                            _id: job._id,
                            status: job.status,
                            payload: job.payload,
                            nodeId: job.nodeId
                        },
                        {
                            $set: {
                                nodeId,
                                status: 'queued',
                                attempts: 0,
                                maxAttempts: 3,
                                runAfter: new Date(),
                                updatedAt: new Date(),
                                'payload.pooled': true,
                                'payload.keepOriginal': true
                            },
                            $unset: {
                                leaseUntil: '',
                                leaseOwner: '',
                                startedAt: '',
                                completedAt: '',
                                result: '',
                                error: '',
                                assetStateReconciled: '',
                                assetStateRetryAt: ''
                            }
                        },
                        { session }
                    );
                    const marked = await assets.updateOne(
                        { _id: asset._id, url: asset.url, mediaIndex: null },
                        {
                            $set: {
                                mediaProcessing: true,
                                videoOriginal: { file: input.name, bytes: body.size }
                            },
                            $unset: {
                                mediaFailed: '',
                                mediaFailure: '',
                                previewUrl: '',
                                sizes: '',
                                blurhash: ''
                            }
                        },
                        { session }
                    );
                    if (!changed.matchedCount || !marked.matchedCount)
                        throw Error('Video changed during recovery');
                },
                { writeConcern: { w: 'majority' } }
            )
        );
    }
    return 'queued';
}
