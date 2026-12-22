import { ObjectId, type Db, type Document } from 'mongodb';

import { tilePools } from '../installation';
import type { UpgradeRuntime } from './upgradeConfig';

const pending = {
    type: { $in: ['process_video_asset', 'process_image_asset', 'process_image_tiles'] },
    status: { $in: ['queued', 'running'] },
    $or: [{ type: 'process_image_tiles' }, { nodeId: { $not: /^media:/ } }]
};
export function legacyInput(job: Document) {
    const p = job.payload;
    const video = job.type === 'process_video_asset';
    if (
        !p ||
        p.sourcePath ||
        p.outputPath ||
        p.previewPath ||
        p.pooled ||
        typeof p.uploadId !== 'string' ||
        !/^[-\w]+$/.test(p.uploadId) ||
        typeof p.sourceFilename !== 'string' ||
        !/^[-\w]+\.[\w]+$/.test(p.sourceFilename) ||
        p.sourceFilename !== (video ? p.uploadId + '_raw' : p.uploadId) + p.sourceExt
    )
        return;
    return { video, name: p.sourceFilename, url: video ? p.uploadId + '.mp4' : p.sourceFilename };
}

export async function checkPendingTilePools(db: Db, failures: string[], runtime: UpgradeRuntime) {
    const allowed = tilePools(runtime.settings);
    for (const pool of await db
        .collection('jobs')
        .distinct('nodeId', { type: 'process_image_tiles', status: pending.status })) {
        if (!allowed.has(pool))
            failures.push(
                'Pending tile work requires IMAGE_DEEP_ZOOM_NODE_ID or IMAGE_DEEP_ZOOM_POOL_IDS for pool ' +
                    String(pool)
            );
    }
    if (
        await db
            .collection('jobs')
            .findOne({ type: 'process_image_tiles', status: pending.status, nodeId: null })
    )
        failures.push('Missing tile worker pool on pending job');
}

export async function inspectLegacyJobs(db: Db, failures: string[], runtime?: UpgradeRuntime) {
    const plans = [];
    const jobs = db.collection('jobs');
    for await (const job of jobs.find(pending)) {
        const id = String(job._id);
        const item = { id, type: String(job.type), status: String(job.status) };
        if (job.type === 'process_image_tiles') {
            if (!tilePools(runtime?.settings ?? {}).has(job.nodeId))
                failures.push(
                    'Drain tile job ' + id + ' or retain its IMAGE_DEEP_ZOOM_NODE_ID and volume'
                );
            plans.push({ ...item, action: 'tile worker' });
            continue;
        }
        const input = legacyInput(job);
        const active =
            job.status === 'running' &&
            (!(job.leaseUntil instanceof Date) ||
                (await jobs.findOne({ _id: job._id, $expr: { $gt: ['$leaseUntil', '$$NOW'] } })));
        const asset =
            input &&
            (await db
                .collection('assets')
                .findOne({ url: input.url, deletedAt: null }, { projection: { _id: 1 } }));
        if (
            active ||
            !asset ||
            !input ||
            !runtime?.legacyMedia ||
            !(await runtime.legacyMedia(input, false))
        ) {
            failures.push(
                'Drain legacy media job ' +
                    id +
                    ' on its original worker or restore its asset and source before upgrading'
            );
            plans.push({ ...item, action: 'drain' });
        } else plans.push({ ...item, action: 'adopt' });
    }
    return plans;
}

// File staging is idempotent and precedes the conditional ownership change. No
// original input is deleted, even if the gateway dies between these two writes.
export async function adoptLegacyJob(db: Db, id: string, runtime: UpgradeRuntime) {
    const jobs = db.collection('jobs');
    const job = await jobs.findOne({ ...pending, _id: new ObjectId(id) });
    const input = job && legacyInput(job);
    if (
        !job ||
        !input ||
        !runtime.legacyMedia ||
        (job.status === 'running' && !(job.leaseUntil instanceof Date)) ||
        !(await db
            .collection('assets')
            .findOne({ url: input.url, deletedAt: null }, { projection: { _id: 1 } }))
    )
        throw Error('Legacy media job changed ' + id);
    const nodeId = await runtime.legacyMedia(input, true);
    if (typeof nodeId !== 'string' || !nodeId.startsWith('media:'))
        throw Error('Cannot stage legacy job ' + id);
    const updated = await jobs.updateOne(
        {
            _id: job._id,
            nodeId: job.nodeId,
            status: job.status,
            ...(job.status === 'running' ? { $expr: { $lte: ['$leaseUntil', '$$NOW'] } } : {}),
            payload: job.payload,
            leaseUntil: job.leaseUntil ?? null,
            leaseOwner: job.leaseOwner ?? null
        },
        {
            $set: {
                nodeId,
                status: 'queued',
                runAfter: new Date(),
                updatedAt: new Date(),
                ...(input.video ? { 'payload.pooled': true, 'payload.keepOriginal': true } : {})
            },
            $unset: {
                leaseOwner: '',
                leaseUntil: '',
                lastHeartbeatAt: '',
                startedAt: '',
                assetStateReconciled: ''
            }
        },
        { writeConcern: { w: 'majority' } }
    );
    if (!updated.matchedCount) throw Error('Legacy media job changed ' + id);
}
