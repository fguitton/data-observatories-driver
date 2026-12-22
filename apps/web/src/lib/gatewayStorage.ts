import { db } from '@repo/db';

import { objectStore } from './assetStorage';
import { storageGuard, verifyWorkerStorage } from './libraryIdentity';
import { ASSET_DIR } from './serverVariables';

export const verifyGatewayStorage = storageGuard(() =>
    verifyWorkerStorage(db, objectStore(), ASSET_DIR)
);
