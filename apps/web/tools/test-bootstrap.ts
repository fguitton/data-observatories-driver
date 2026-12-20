import type { Db } from 'mongodb';

// A test account represents a configured installation, even for the legacy HTTP fixture.
export async function markBootstrapComplete(db: Db, now: number) {
    const updatedAt = new Date(now).toISOString();
    // oxlint-disable-next-line repo/no-direct-db-collection -- Insert raw pre-upgrade records in the disposable database before the gateway starts.
    await db.collection('config').insertMany([
        {
            key: 'bootstrap.phase',
            value: 'completed',
            encrypted: false,
            updatedAt,
            updatedBy: 'test-harness',
            version: 1
        },
        {
            key: 'bootstrap.completedAt',
            value: updatedAt,
            encrypted: false,
            updatedAt,
            updatedBy: 'test-harness',
            version: 1
        },
        ...Object.entries({
            'smtp.host': process.env.TEST_SMTP_HOST || '127.0.0.1',
            'smtp.port': 1025,
            'smtp.user': 'local',
            'smtp.pass': 'local',
            'smtp.from': 'admin@test.local'
        }).map(([key, value]) => ({
            key,
            value,
            version: 1,
            updatedAt,
            updatedBy: 'test-harness',
            encrypted: false
        })),
        // The actors' domain: these addresses get an account when they first sign in (decision 111).
        {
            key: 'auth.allowedDomains',
            value: ['test.local'],
            encrypted: false,
            updatedAt,
            updatedBy: 'test-harness',
            version: 1
        }
    ]);
}
