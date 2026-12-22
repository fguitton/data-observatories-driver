import { db } from '@repo/db';

import { objectStore } from '../lib/assetStorage';
import { verifyWorkerStorage } from '../lib/libraryIdentity';
import { ASSET_DIR } from '../lib/serverVariables';
import { checkBundle } from '../server/capture/browser';
import { startCaptureWorker } from '../server/capture/worker';

// Standalone role. The gateway alone owns migrations and adoption of storage.
async function verify() {
    await verifyWorkerStorage(db, objectStore(), ASSET_DIR);
}
await verify();
await checkBundle();
const stop = startCaptureWorker();
let stopping = false;
async function close(failed = false) {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    if (failed) process.exitCode = 1;
    try {
        await stop();
    } finally {
        await db.client.close();
    }
}
const timer = setInterval(() => void verify().catch(() => close(true)), 30000);
process.once('SIGTERM', () => void close());
process.once('SIGINT', () => void close());
