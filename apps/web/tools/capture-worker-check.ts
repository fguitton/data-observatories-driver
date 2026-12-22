import assert from 'node:assert/strict';

import { ObjectId } from 'mongodb';
import sharp from 'sharp';

import { repository } from '../src/server/workspace/store';

const url = new URL(process.env.LIBRARY_TEST_MONGO!);
assert(['127.0.0.1', 'localhost'].includes(url.hostname));
if (process.env.VIZZY_S3_ENDPOINT) {
    assert(
        process.argv.includes('--disposable-s3') &&
            new URL(process.env.VIZZY_S3_ENDPOINT).hostname === '127.0.0.1' &&
            process.env.VIZZY_S3_BUCKET === 'capture-test'
    );
}
const { objectStore } = await import('../src/lib/assetStorage');
const store = objectStore();
url.pathname = '/capture_test_' + new ObjectId();
process.env.SERVER_DATABASE_URL = url.toString();
process.env.VIZZY_CAPTURE_WORKER = '1';
const { db } = await import('@repo/db');
assert.equal(db.databaseName, url.pathname.slice(1));
const { collections, dbCol } = await import('../src/server/collections');
const { startCaptureWorker } = await import('../src/server/capture/worker');
const { publishedStill, historyImage } = await import('../src/server/capture/read');
let stop: (() => Promise<void>) | undefined;
try {
    const versionId = dbCol.versions.newId(),
        project = String(new ObjectId()),
        stage = 'wide';
    const repo = repository(collections.workspace, store, project);
    const config = {
        cx: 240,
        cy: 60,
        width: 80,
        height: 80,
        visible: true,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        zIndex: 1
    };
    const saved = await dbCol.commits.insert({
        projectId: project,
        stageId: stage,
        parentId: null,
        authorEmail: null,
        message: 'Capture',
        content: {
            slides: [
                {
                    id: 'intro',
                    name: 'Test',
                    order: 0,
                    layers: [
                        {
                            type: 'text',
                            config,
                            numericId: 1,
                            textHtml: '<div style="height:48px;background:#0f0"></div>'
                        }
                    ]
                }
            ]
        },
        isAutoSave: false,
        isMutableHead: false,
        versionId
    });
    const commit = saved.id;
    // oxlint-disable-next-line repo/no-direct-db-collection -- stage pointers on this isolated disposable database
    const projects = db.collection('projects');
    await projects.insertOne({
        _id: new ObjectId(project),
        _version: 3,
        workspaceVersion: 1,
        name: 'Capture test',
        visibility: 'public',
        collaborators: [],
        stages: [
            {
                id: stage,
                name: 'Wide',
                layout: { columns: 2, rows: 1, screenWidth: 240, screenHeight: 120 },
                publishedCommitId: new ObjectId(commit)
            }
        ]
    });
    const source = 'a'.repeat(40);
    await db.client.withSession(async (session) =>
        dbCol.versions.stage(session, versionId, {
            projectId: project,
            branch: '',
            kind: 'save',
            git: true,
            message: 'Test',
            authorEmail: null,
            snapshots: [{ stageId: stage, commitId: commit }],
            sourceCommit: source,
            build: { status: 'passed' }
        })
    );
    const artifact = await repo.put(
        Buffer.from(
            JSON.stringify({
                commit: source,
                configVersion: 1,
                programs: [
                    {
                        kind: 'application',
                        name: 'Project',
                        code: `
 vizzyWaitUntil(new Promise(resolve=>{
 vizzyPort.onmessage=({data})=>{
 if(data.value?.votes!==9||data.value.secret)throw Error();
 document.body.style.background=vizzyContext.col?'blue':'red';resolve()};
 vizzyPort.postMessage({type:'follow_public'})}));`
                    },
                    {
                        kind: 'backend',
                        name: 'Project',
                        code: 'throw Error("Never run a duplicate backend")'
                    }
                ]
            })
        )
    );
    await collections.workspace.releases.insertOne({
        _id: commit,
        project,
        stage,
        source,
        configVersion: 1,
        artifact,
        created: new Date(),
        approvedBy: 'test',
        tasks: [],
        backend: true
    });
    await collections.workspace.runs.insertOne({
        _id: commit + ':backend:old',
        project,
        capture: { artifact, slide: 'intro' },
        updated: new Date(),
        state: JSON.stringify({ secret: 'private', preview: true, public: { votes: 9 } }),
        owner: 'stopped',
        attempt: 'test',
        due: new Date(0),
        until: new Date(0)
    });
    {
        const { installation, installationVersion } = await import('@repo/db/installation');
        const { verifyDestination } = await import('../../../packages/db/src/storageDestination');
        const { storageIdentity } = await import('../src/lib/localPool');
        const { ASSET_DIR } = await import('../src/lib/serverVariables');
        const { storageMarkerKey } = await import('@repo/db/installation');
        const token = crypto.randomUUID();
        if (store) await store.put(storageMarkerKey, new Blob([token]), undefined, true);
        await installation(db).insertOne({
            ...(store
                ? { storageIdentity: token }
                : { localPool: await storageIdentity(ASSET_DIR) }),
            _id: 'studio',
            phase: 'ready',
            version: installationVersion,
            target: installationVersion,
            updatedAt: new Date()
        });
        await verifyDestination(db, store?.namespace);
    }
    if (process.argv.includes('--standalone')) {
        const worker = Bun.spawn(
            [process.execPath, '--no-env-file', '.output/capture-worker/worker.mjs'],
            {
                env: { ...process.env, SERVER_DATABASE_URL: url.toString() },
                stdout: 'inherit',
                stderr: 'inherit'
            }
        );
        stop = async () => {
            worker.kill();
            await worker.exited;
        };
    } else stop = startCaptureWorker();
    const { scheduleVersion } = await import('../src/server/capture/schedule');
    await scheduleVersion(versionId);
    const end = Date.now() + 40000;
    let job;
    while (Date.now() < end) {
        job = await collections.captures.findOne({ commit, published: true });
        if (
            job?.problem ||
            (job?.picture &&
                (await collections.captures.findOne({ commit, published: false, status: 'ready' })))
        )
            break;
        await Bun.sleep(250);
    }
    assert(
        job?.picture,
        'Missing preview. ' +
            job?.problem +
            ' ' +
            JSON.stringify(await collections.captureWorkers.findOne({}))
    );
    assert.equal(job.picture.source, 'snapshot');
    if (store)
        assert((await store.size('workspaces/' + project + '/objects/' + job.picture.image))! > 0);
    const req = new Request(
        'http://localhost/api/still?project=' +
            project +
            '&commit=' +
            commit +
            '&slide=intro&full=1'
    );
    const response = await publishedStill(req, {});
    assert.equal(response.status, 200);
    assert.equal(
        (await publishedStill(new Request(req.url.replace('&slide=intro', '')), {})).status,
        200
    );
    const pixels = await sharp(Buffer.from(await response.arrayBuffer()))
        .raw()
        .toBuffer();
    for (const [x, channel] of [
        [5, 0],
        [239, 1],
        [240, 1],
        [475, 2]
    ])
        assert(pixels[(60 * 480 + x) * 3 + channel] > 200);
    await projects.updateOne({ _id: new ObjectId(project) }, { $set: { visibility: 'private' } });
    assert.equal((await publishedStill(req, {})).status, 404);
    await projects.updateOne(
        { _id: new ObjectId(project) },
        { $set: { visibility: 'public', 'stages.0.publishedCommitId': null } }
    );
    assert.equal((await publishedStill(req, {})).status, 404);
    assert(
        (await historyImage(repo, commit, 'intro')).image?.startsWith('data:image/webp;base64,')
    );
    console.log('Published backfill, expired checkpoint, storage, projection and withdrawal OK');
} finally {
    await stop?.();
    await db.dropDatabase();
    await db.client.close();
}
