// Optional compaction of unpinned working copies. Saved versions use the compatible reader.
// --apply rewrites working copies in place, so it first holds editing in the database: every
// gateway refuses new editor sessions until the run ends, and the run refuses unless every live
// gateway then reports, in a heartbeat after the hold, that it has no editor open.
import { parseArgs } from 'node:util';

import { moveStoredBackgrounds } from '@repo/db/collections';
import { MongoClient } from 'mongodb';

import { EDITING_HOLDS, holdEditing, type EditingHold } from '../src/server/cluster/editingHold';
import { CLUSTER_MEMBERS, type Member } from '../src/server/cluster/registry';

const { values } = parseArgs({ options: { apply: { type: 'boolean' } } });
const uri = process.env.SERVER_DATABASE_URL;
if (!uri) throw Error('Set SERVER_DATABASE_URL');
const client = await MongoClient.connect(uri);
try {
    const db = client.db();
    const hold = values.apply
        ? await holdEditing(
              {
                  members: client.db().collection<Member>(CLUSTER_MEMBERS),
                  holds: client.db().collection<EditingHold>(EDITING_HOLDS)
              },
              'move-slide-backgrounds'
          )
        : null;
    if (hold) console.log('Editing is held; no gateway has an editor open.');
    let rows;
    try {
        rows = await moveStoredBackgrounds(db, !!values.apply);
    } finally {
        await hold?.release();
    }
    for (const row of rows)
        console.log(
            row.action,
            row.projectId,
            row.id,
            row.workingCopy ? 'working copy' : 'version',
            row.slides + (row.slides === 1 ? ' slide' : ' slides')
        );
    for (const row of rows)
        if (row.review.length) console.warn('Review', row.id, JSON.stringify(row.review));
    if (rows.some((row) => row.action === 'review')) process.exitCode = 1;
    const count = (action: string) => rows.filter((r) => r.action === action).length;
    console.log({
        database: db.databaseName,
        [values.apply ? 'commitsMoved' : 'commitsToMove']: count('moved'),
        commitsKept: count('kept'),
        blocked: count('review')
    });
} finally {
    await client.close();
}
