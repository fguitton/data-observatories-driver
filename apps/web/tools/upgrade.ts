/// <reference types="bun" />
import { parseArgs } from 'node:util';

import { applyUpgrade, planUpgrade } from '@repo/db/upgrade';
import { MongoClient } from 'mongodb';

import { createObjectStore } from '../src/lib/assetStorage';

const { values } = parseArgs({
    options: {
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
        key: process.env.SERVER_CONFIG_ENCRYPTION_KEY,
        settings: process.env,
        namespace: (settings: Record<string, string | undefined>) =>
            createObjectStore(settings)?.namespace
    };
    const before = await planUpgrade(db, values.registration, runtime);
    console.log(JSON.stringify(before, null, 2));
    if (before.failures.length) throw Error('Resolve preflight failures before upgrading');
    if (values.apply && before.registration.action === 'choose')
        throw Error(
            'Choose --registration DOMAIN[,DOMAIN] or --registration invite-only for this installation.'
        );
    if (values.apply)
        console.log('Verified', await applyUpgrade(db, true, values.registration, runtime));
} finally {
    await client.close();
}
