import { afterAll, expect, mock, test } from 'bun:test';
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ObjectId } from 'mongodb';

import { collectionsStub } from './serverStubs';

// Originals are always kept: a finished video job leaves its uploaded source where it was.
const root = await mkdtemp(join(tmpdir(), 'vizzy-video-original-'));
const assets = join(root, 'assets');
const inputs = join(assets, '.video-inputs');
await mkdir(inputs, { recursive: true });
const source = 'clip_raw.webm';
await copyFile(
    join(import.meta.dir, '../../../../tooling/development/media/wave.webm'),
    join(inputs, source)
);
afterAll(() => rm(root, { recursive: true, force: true }));

const job = {
    _id: new ObjectId(),
    nodeId: 'pool',
    type: 'process_video_asset',
    status: 'running',
    leaseOwner: 'worker',
    payload: {
        uploadId: 'clip',
        sourceFilename: source,
        sourceExt: '.webm',
        pooled: true,
        duration: 0,
        numericId: 0
    }
};
let claimed = false;
let settle: (outcome: string) => void;
const outcome = new Promise<string>((resolve) => (settle = resolve));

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
    claimNextJob: async () => (claimed ? null : ((claimed = true), job)),
    completeJob: async () => (settle('completed'), true),
    failJob: async (_id: unknown, _owner: unknown, error: string) => (settle(error), true)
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

const { videoToolsReady } = await import('../../src/lib/jobs/mediaTools');
const { processSlots } = await import('../../src/server/processSlot');
const { startMediaWorker } = await import('../../src/lib/jobs/mediaWorker');

test('an encoded video keeps its original upload', async () => {
    // Without FFmpeg the worker would leave the video queued, so fail now instead of waiting.
    expect(await videoToolsReady()).toBe(true);
    const stop = await startMediaWorker();
    try {
        expect(await outcome).toBe('completed');
    } finally {
        await stop?.();
        delete processSlots.__vizzyMediaWorker;
    }
    expect((await stat(join(inputs, source))).isFile()).toBe(true);
    expect(await readdir(assets)).toEqual(expect.arrayContaining(['clip.mp4', '.video-inputs']));
}, 60000);
