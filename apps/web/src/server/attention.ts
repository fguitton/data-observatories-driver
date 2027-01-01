import { projectLibraryCollections } from '@repo/db/project-library';
import type { Db } from 'mongodb';

import { trashSummary } from './trash';

/** Media that failed to process and is still in use: not removed, not an internal derivative. */
const failedMedia = { deletedAt: null, hidden: { $ne: true }, mediaFailure: { $type: 'object' } };

/** Partial indexes so Needs attention counts failures and Trash without reading every asset. */
export async function indexContentSignals(db: Db) {
    const assets = projectLibraryCollections(db).assets;
    await assets.createIndex(
        { 'mediaFailure.at': 1 },
        { name: 'failedMedia', partialFilterExpression: { mediaFailure: { $type: 'object' } } },
        {}
    );
    await assets.createIndex(
        { deletedAt: 1 },
        { name: 'trashed', partialFilterExpression: { deletedAt: { $gt: 0 } } },
        {}
    );
}

/**
 * What needs attention in Content, from the data Vizzy holds (OPS-13): media whose processing
 * failed, in projects and shared media, and removed media waiting in Trash, each with since when.
 */
export async function contentSignals(db: Db) {
    const assets = projectLibraryCollections(db).assets;
    const [count, oldest, trash] = await Promise.all([
        assets.countDocuments(failedMedia),
        assets.findOne(failedMedia, {
            projection: { 'mediaFailure.at': 1 },
            sort: { 'mediaFailure.at': 1 }
        }),
        trashSummary(db)
    ]);
    const since = Number(oldest?.mediaFailure?.at);
    return {
        failedMedia: { count, since: Number.isFinite(since) ? since : null },
        trash
    };
}
export type ContentSignals = Awaited<ReturnType<typeof contentSignals>>;
