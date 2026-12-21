import type { ClientSession } from 'mongodb';

import type { ConflictItem, ReviewChoice, ReviewState } from '~/lib/mergeReview';

import { WorkspaceError, type WorkspaceDB } from './store';

export type Review = ReviewState & {
    _id: string;
    schema: 1;
    project: string;
    branch: string;
    startedBy: string;
    createdAt: Date;
    keys: string[];
    editable: string[];
    inputs: string;
};
const stale = () =>
    new WorkspaceError(
        'This review changed. Compare the shared choices before continuing. Your local choices are kept.',
        409
    );
function collection(db: WorkspaceDB) {
    if (!db.reviews) throw new WorkspaceError('Shared merge reviews unavailable.', 503);
    return db.reviews;
}
export async function openReview(
    db: WorkspaceDB,
    id: string,
    project: string,
    branch: string,
    by: string,
    inputs: string,
    items: ConflictItem[]
) {
    if (items.length > 500 || new Set(items.map((c) => c.key)).size !== items.length)
        throw new WorkspaceError(
            'Resolve some changes on the experiment before merging. Too many or overlapping conflicts.',
            409
        );
    const initial: Review = {
        _id: id,
        schema: 1,
        project,
        branch,
        startedBy: by,
        createdAt: new Date(),
        by,
        revision: 0,
        state: 'open',
        choices: [],
        inputs,
        keys: items.map((c) => c.key),
        editable: items.filter((c) => c.file).map((c) => c.key)
    };
    const reviews = collection(db);
    try {
        await reviews.updateOne(
            { _id: id },
            { $setOnInsert: initial },
            { upsert: true, writeConcern: { w: 'majority' } }
        );
    } catch (e) {
        if ((e as { code?: number }).code !== 11000) throw e;
    }
    return getReview(db, id, project, branch);
}
export async function getReview(db: WorkspaceDB, id: string, project: string, branch: string) {
    const row = await collection(db).findOne(
        { _id: id, project, branch, schema: 1 },
        { readConcern: { level: 'majority' } }
    );
    if (!row) throw new WorkspaceError('Review unavailable. Check the changes again.', 404);
    return row;
}
export function reviewState(row: Review): ReviewState {
    const { revision, state, by, choices, versionId } = row;
    return { revision, state, by, choices, versionId };
}
export function checkReview(row: Review, revision: number, choices: ReviewChoice[]) {
    if (row.state !== 'open' || row.revision !== revision) throw stale();
    const keys = new Set(choices.map((c) => c.key));
    if (
        keys.size !== choices.length ||
        choices.some(
            (c) => !row.keys.includes(c.key) || ('text' in c && !row.editable.includes(c.key))
        ) ||
        Buffer.byteLength(JSON.stringify(choices)) > 256000
    )
        throw new WorkspaceError(
            'Choose only listed conflicts. Keep the shared choices under 256 KB.',
            409
        );
}
export async function shareReview(
    db: WorkspaceDB,
    row: Review,
    revision: number,
    by: string,
    choices: ReviewChoice[],
    session: ClientSession,
    versionId?: string
) {
    checkReview(row, revision, choices);
    if (versionId && choices.length !== row.keys.length) throw stale();
    const updated = await collection(db).findOneAndUpdate(
        { _id: row._id, schema: 1, revision, state: 'open' },
        {
            $set: { by, choices, ...(versionId ? { state: 'merged' as const, versionId } : {}) },
            $inc: { revision: 1 }
        },
        { session, returnDocument: 'after' }
    );
    if (!updated) throw stale();
    return reviewState(updated);
}
