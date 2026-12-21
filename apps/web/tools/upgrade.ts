/// <reference types="bun" />
import { parseArgs } from 'node:util';

import { coordinateUpgrade } from '@repo/db/installation-upgrade';
import { planUpgrade } from '@repo/db/upgrade';
import { MongoClient } from 'mongodb';

import { createObjectStore } from '../src/lib/assetStorage';
import { reclaimGitObjects } from '../src/server/workspace/gitRetention';
import { upgradeRuntime } from '../src/server/workspace/upgradeRuntime';

const { values } = parseArgs({
    options: {
        'reclaim-git': { type: 'boolean' },
        'acknowledge-signage': { type: 'boolean' },
        apply: { type: 'boolean' },
        offline: { type: 'boolean' },
        database: { type: 'string' },
        registration: { type: 'string' },
        // Older invocation scripts already pass this. Conversion is now the default.
        'compact-backgrounds': { type: 'boolean' }
    }
});
const uri = process.env.SERVER_DATABASE_URL;
if (!uri) throw Error('Set SERVER_DATABASE_URL including the database name');
const client = await MongoClient.connect(uri, { writeConcern: { w: 'majority' } });
try {
    const db = client.db();
    if (values.apply && (!values.offline || values.database !== db.databaseName))
        throw Error('Stop all writers and confirm --offline --database NAME');
    const runtime = {
        acknowledgeSignage: values['acknowledge-signage'],
        reclaimGit: values['reclaim-git']
            ? async (database: import('mongodb').Db, renew: () => Promise<void>) => {
                  console.log(
                      'Reclaimed Git objects',
                      await reclaimGitObjects(database, createObjectStore(process.env), renew)
                  );
              }
            : undefined,
        ...upgradeRuntime(process.env)
    };
    const before = await planUpgrade(db, values.registration, runtime);
    console.log(JSON.stringify(before, null, 2));
    if (before.failures.length) throw Error('Resolve preflight failures before upgrading');
    if (values['reclaim-git'])
        console.log(
            'Unreferenced Git objects',
            await reclaimGitObjects(db, createObjectStore(process.env))
        );
    if (values.apply) {
        await coordinateUpgrade(db, runtime, { force: true, registration: values.registration });
        console.log('Verified', await planUpgrade(db, undefined, runtime));
    }
} finally {
    await client.close();
}
