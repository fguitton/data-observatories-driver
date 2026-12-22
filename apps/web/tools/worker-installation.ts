import { installation, installationVersion, readInstallation } from '@repo/db/installation';
import type { Db } from 'mongodb';

import { verifyDestination } from '../../../packages/db/src/storageDestination';

// Standalone worker tests have no gateway to pin their disposable media directory.
export async function installWorkerFixture(db: Db) {
    if (
        !/^(worker_test_|media_test_|vizzy_test_|vizzy_ui_disposable_)[a-f0-9]+$/.test(
            db.databaseName
        ) ||
        process.env.VIZZY_S3_ENDPOINT
    )
        throw Error('Expected disposable local worker database');
    if (await readInstallation(db)) return;
    const { mediaPool } = await import('../src/lib/jobs/mediaPool');
    await verifyDestination(db, undefined);
    await installation(db).insertOne({
        _id: 'studio',
        version: installationVersion,
        target: installationVersion,
        phase: 'ready',
        updatedAt: new Date(),
        localPool: await mediaPool()
    });
}
