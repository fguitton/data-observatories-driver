import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';

import { workspaceCollections } from '@repo/db/project-library';
import { MongoClient } from 'mongodb';

import type { WorkspaceDocuments } from '../src/server/collections';
import { serviceControl } from '../src/server/workspace/deployment';
import { diagnostics } from '../src/server/workspace/diagnostics';
import { claim, checkpoint, retryBackend, controlTask } from '../src/server/workspace/runs';
import { programEvents, platformEvent } from '../src/server/workspace/trace';

const uri = process.env.VIZZY_TEST_MONGO;
if (!uri) throw Error('Set VIZZY_TEST_MONGO to a disposable replica set');
const client = await MongoClient.connect(uri);
const db = client.db('recovery_' + randomUUID().replaceAll('-', ''));
const { runs, journal } = workspaceCollections<WorkspaceDocuments>(db);
const project = 'p';
try {
    for (const kind of ['backend', 'service', 'task']) {
        const id = 'p:' + kind + ':Count';
        const take = (owner: string, r = 'r1') => claim(runs, id, owner, undefined, project, r);
        const first = (await take('one'))!;
        assert.ok(await checkpoint(runs, first, { count: 17 }, 0));
        for (let i = 1; i <= 6; i++) {
            const run = (await take(i % 2 ? 'one' : 'two'))!;
            assert.ok(run);
            assert.equal(await take('competitor'), null);
            assert.equal(
                await checkpoint(
                    runs,
                    first,
                    {},
                    0,
                    true,
                    undefined,
                    'old',
                    false,
                    undefined,
                    'r1'
                ),
                false
            );
            assert.ok(
                await checkpoint(
                    runs,
                    run,
                    null,
                    1,
                    true,
                    undefined,
                    'execution failed',
                    false,
                    undefined,
                    'r1'
                )
            );
            const row = (await runs.findOne({ _id: id }))!;
            assert.equal(row.faultCount, i);
            assert.deepEqual(JSON.parse(row.state!), { count: 17 });
            assert.equal(!!row.gaveUpAt, i === 6);
            assert.ok(!(await take('other')));
            if (i < 6) assert.ok(row.due.getTime() - row.failedAt!.getTime() >= 2000);
            await runs.updateOne({ _id: id }, { $set: { due: new Date(0) } });
        }
        assert.ok(!(await take('other')));
        const [row] = (await diagnostics(runs, project, undefined, [id])).current;
        assert.ok(row.gaveUpAt && row.checkpointAt);
        const token = row.controlVersion!;
        if (kind === 'backend') {
            assert.ok(!(await retryBackend(runs, 'other', id, token)));
            assert.ok(await retryBackend(runs, project, id, token));
            assert.ok(!(await retryBackend(runs, project, id, token)));
        } else if (kind === 'service') {
            const request = {
                name: 'Count',
                release: 'r1',
                version: token,
                requestId: randomUUID(),
                action: 'restart' as const
            };
            await client.withSession((session) =>
                session.withTransaction(async () => {
                    assert.ok(await serviceControl(runs, project, request, session));
                    assert.ok(!(await serviceControl(runs, project, request, session)));
                })
            );
        } else assert.ok(await controlTask(runs, project, id, token, 'restart'));
        const next = (await take('other'))!;
        assert.equal(next.faultCount, undefined);
        assert.deepEqual(JSON.parse(next.state!), { count: 17 });
        await runs.updateOne(
            { _id: id },
            { $set: { until: new Date(0), faultRelease: 'r1', gaveUpAt: new Date() } }
        );
        assert.ok(!(await take('same')));
        assert.ok(await take('new', 'r2'));
    }
    const line = (name: string) =>
        platformEvent(
            journal,
            project,
            'server/services/' + name + '.ts',
            'artifact',
            name,
            'r1',
            'retrying'
        );
    line('A');
    for (let n = 0; n < 40; n++) line('B');
    for (
        let i = 0;
        i < 40 && (await programEvents(journal, project, 'server/services/B.ts')).length < 40;
        i++
    )
        await Bun.sleep(30);
    assert.equal((await programEvents(journal, project, 'server/services/A.ts')).length, 1);
    assert.equal((await programEvents(journal, 'other', 'server/services/A.ts')).length, 0);
    console.log(
        'PASS cross-owner restart policy, stale writes, manual retry, retained checkpoints, release change and log isolation'
    );
} finally {
    await db.dropDatabase();
    await client.close();
}
