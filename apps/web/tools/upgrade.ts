import { parseArgs } from 'node:util';

import { applyUpgrade, planUpgrade } from '@repo/db/upgrade';
import { MongoClient } from 'mongodb';

const { values } = parseArgs({
    options: {
        apply: { type: 'boolean' },
        offline: { type: 'boolean' },
        database: { type: 'string' },
        registration: { type: 'string' },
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
    const before = await planUpgrade(db, values.registration);
    console.log(JSON.stringify(before, null, 2));
    if (before.failures.length) throw Error('Resolve preflight failures before upgrading');
    if (values.apply && before.registration.action === 'choose')
        throw Error(
            'Choose --registration DOMAIN[,DOMAIN] or --registration invite-only for this installation.'
        );
    if (values.apply)
        console.log(
            'Verified',
            await applyUpgrade(db, values['compact-backgrounds'], values.registration)
        );
} finally {
    await client.close();
}
