// Compare main 8a98d7f8 access gates with the migrated V2 account. Only synthetic identities enter the target.
import assert from 'node:assert/strict';

import { MongoClient } from 'mongodb';

import { RolesCollection, assigned } from '../../packages/db/src/collections/roles.collection';
import type { UserDocument } from '../../packages/db/src/documents';
import { effective, type Account, type Permission } from '../../packages/db/src/permissions';

const from = process.env.VIZZY_UPGRADE_SOURCE!;
const to = process.env.VIZZY_TEST_MONGO!;
assert(
    new URL(from).pathname.length > 1 &&
        /^mongodb:\/\/127\.0\.0\.1:\d+\/\?directConnection=true$/.test(to) &&
        new URL(from).host !== new URL(to).host
);
const source = new MongoClient(from),
    target = new MongoClient(to);
const database = target.db('vizzy_roles_' + crypto.randomUUID().replaceAll('-', ''));
const repo = new RolesCollection(database);
// The fixed role ladder (decision 33), independent of the resolver. Operators run the facility,
// content and execution (decision 7); administrators also manage people, settings and the audit log.
function baseline(row: Account) {
    const result: Permission[] = [];
    // An account with no stored role is a User (decision 48); a retired Viewer or Editor becomes
    // one (decision 107), and any other stored role holds nothing.
    const role = !row.role || row.role === 'viewer' || row.role === 'editor' ? 'user' : row.role;
    if (!['user', 'operator', 'admin'].includes(role)) return result;
    const admin = role === 'admin';
    const staff = admin || role === 'operator';
    if (staff || role === 'user') result.push('projects.edit');
    if (staff || row.trustedPublisher) result.push('project.publish');
    if (staff)
        result.push(
            'signage.manage',
            'project.audit.view',
            'media.public',
            'processing.view',
            'processing.manage',
            'walls.manage',
            'devices.manage',
            'cluster.view'
        );
    if (admin) result.push('audit.view', 'inputs.manage');
    return result.sort();
}

type Legacy = Account & {
    canManageSignage?: boolean | null;
    roleIds?: string[];
    permissionsVersion?: number;
};
/** main authz, signageAccess and admin.fns gates before project membership checks. */
function differences(before: Legacy, after: Permission[], role: unknown) {
    const staff = before.role === 'admin' || before.role === 'operator';
    const signage = before.canManageSignage === true;
    const edit = after.includes('projects.edit');
    const gates: [string, boolean, boolean][] = [
        [
            'publish',
            staff || signage || before.trustedPublisher === true,
            edit && after.includes('project.publish')
        ],
        ['edit own or collaborated loop', staff || signage, edit],
        ['manage all loops', staff, after.includes('signage.manage')],
        ['wall draft override', staff, edit && role === 'admin'],
        ['remove shared media', staff, after.includes('media.public')],
        ['project audit', staff, after.includes('project.audit.view')]
    ];
    return gates
        .filter(([, old, next]) => old !== next)
        .map(([gate, old]) => (old ? 'lost ' : 'gained ') + gate);
}
try {
    const rows: Legacy[] = await source
        .db()
        .collection('user')
        .find<Legacy>(
            {},
            {
                projection: {
                    _id: 0,
                    role: 1,
                    trustedPublisher: 1,
                    canManageSignage: 1,
                    roleIds: 1,
                    permissionsVersion: 1
                }
            }
        )
        .toArray();
    const real = rows.length;
    for (const role of ['viewer', 'editor', 'user', 'operator', 'admin', 'superuser', null])
        for (const trustedPublisher of [false, true])
            for (const canManageSignage of [false, true])
                rows.push({ role, trustedPublisher, canManageSignage });
    const ids = rows.map((row) => row.roleIds);
    const users = database.collection('user');
    await users.insertMany(
        rows.map((row, i) => ({ ...row, email: 'account' + i + '@example.invalid' }))
    );
    await Promise.all([repo.migrate(), repo.migrate()]);
    assert.equal(await repo.migrate(), 0);
    assert.equal(await users.countDocuments({ role: { $in: ['viewer', 'editor'] } }), 0);
    const migrated = await database.collection<UserDocument>('user').find().toArray();
    for (const row of migrated) {
        const i = Number(row.email.split('@')[0]!.slice(7));
        const before = rows[i]!;
        assert.equal(row.canManageSignage, before.canManageSignage);
        assert.equal(row.trustedPublisher, before.trustedPublisher);
        if (!before.permissionsVersion) assert.deepEqual(row.roleIds, assigned(row));
        assert.deepEqual(effective(assigned(row)).sort(), baseline(row));
        const actual = (await repo.resolve(row)).permissions.sort();
        assert.deepEqual(actual, baseline(before));
        const changes = differences(before, actual, row.role);
        if (before.role === 'user' && before.canManageSignage && !before.trustedPublisher)
            assert(changes.includes('lost publish'));
        if (before.role === 'operator') assert.deepEqual(changes, ['lost wall draft override']);
        if (ids[i]?.some((id) => !assigned(row).includes(id)))
            changes.push('review ignored role assignments');
        if (i < real && changes.length) console.log('Source row', i + 1, changes.join(', '));
    }
    console.log(
        'PASS',
        real,
        'source accounts, 28 fixtures, two migrators and replay. V2 policy verified. Review main access changes above.'
    );
} finally {
    try {
        await database.dropDatabase();
    } finally {
        await Promise.all([source.close(), target.close()]);
    }
}
