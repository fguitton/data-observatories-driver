import { afterAll, expect, mock, test } from 'bun:test';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ObjectId } from 'mongodb';

import { collectionsStub } from './serverStubs';

// Originals are always kept: a finished media job leaves the uploaded file where it was.
const root = await mkdtemp(join(tmpdir(), 'vizzy-video-original-'));
const assets = join(root, 'assets');
const inputs = join(assets, '.video-inputs');
await mkdir(inputs, { recursive: true });
const source = 'clip_raw.webm';
await copyFile(
    join(import.meta.dir, '../../../../tooling/development/media/wave.webm'),
    join(inputs, source)
);
const image = 'still.png';
await copyFile(
    join(import.meta.dir, '../../../../tooling/development/media/wave.png'),
    join(assets, image)
);
afterAll(() => rm(root, { recursive: true, force: true }));

const lease = { status: 'running', leaseOwner: 'worker', nodeId: 'pool' };
const jobs = [
    {
        ...lease,
        _id: new ObjectId(),
        type: 'process_video_asset',
        payload: {
            uploadId: 'clip',
            sourceFilename: source,
            sourceExt: '.webm',
            pooled: true,
            duration: 0,
            numericId: 0
        }
    },
    {
        ...lease,
        _id: new ObjectId(),
        type: 'process_image_asset',
        payload: { uploadId: 'still', sourceFilename: image, sourceExt: '.png' }
    }
];
const queue = [...jobs];
const outcomes: string[] = [];
let settle: () => void;
const settled = new Promise<void>((resolve) => (settle = resolve));
const record = (outcome: string) => {
    outcomes.push(outcome);
    if (outcomes.length === jobs.length) settle();
    return true;
};

mock.module('../../src/server/collections', () =>
    collectionsStub({
        dbCol: {},
        collections: { jobs: { watch: () => ({ on() {}, close: async () => {} }) } }
    })
);
/** Replace some exports of a module for this file, and put the real ones back afterwards. */
const fake = async (path: string, exports: Record<string, unknown>) => {
    const real = { ...(await import(path)) };
    mock.module(path, () => ({ ...real, ...exports }));
    afterAll(() => {
        mock.module(path, () => real);
    });
};
await fake('../../src/lib/serverVariables', { ASSET_DIR: assets, TMP_DIR: root });
await fake('../../src/lib/gatewayStorage', { verifyGatewayStorage: async () => {} });
await fake('../../src/lib/jobs/repo', {
    ensureJobIndexes: async () => {},
    markStalledRunningJobs: async () => {},
    heartbeatJob: async () => true,
    claimNextJob: async () => queue.shift() ?? null,
    completeJob: async () => record('completed'),
    failJob: async (_id: unknown, _owner: unknown, error: string) => record(error)
});
await fake('../../src/lib/jobs/mediaPool', {
    mediaPool: async () => 'pool',
    videoInputs: inputs,
    adoptJobs: async () => {},
    startWorkerPresence: () => async () => {}
});
await fake('../../src/lib/jobs/mediaReconcile', { reconcileMedia: async () => {} });
await fake('../../src/lib/jobs/imageTextWorker', { drainImageTextQueue: async () => {} });
await fake('../../src/server/libraryMaintenance', {
    startLibraryMaintenance: () => async () => {}
});
await fake('../../src/server/workspace/mediaIndexer', {
    wakeMediaIndexer: () => {},
    stopMediaIndexer: async () => {}
});

const { processSlots } = await import('../../src/server/processSlot');
const { startMediaWorker } = await import('../../src/lib/jobs/mediaWorker');

test('processed videos and images keep their original uploads byte for byte', async () => {
    const before = {
        video: await readFile(join(inputs, source)),
        image: await readFile(join(assets, image))
    };
    const stop = await startMediaWorker();
    try {
        await settled;
    } finally {
        await stop?.();
        delete processSlots.__vizzyMediaWorker;
    }
    expect(outcomes).toEqual(['completed', 'completed']);
    expect(await readFile(join(inputs, source))).toEqual(before.video);
    expect(await readFile(join(assets, image))).toEqual(before.image);
    expect(await readdir(assets)).toEqual(
        expect.arrayContaining(['clip.mp4', 'clip.jpg', 'still_50.webp'])
    );
}, 60000);
