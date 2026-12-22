import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { BSON, MongoClient, ObjectId, type Db } from 'mongodb';

import { encryptValue } from '../configEnvelope';
import { installation } from '../installation';
import { createCollections, numberExistingReleases } from './index';
import { coordinateUpgrade } from './installationUpgrade';
import { roomTransition } from './roomTransition';
import { planUpgrade, applyUpgrade } from './upgrade';
import { fixtureRuntime } from './upgradeFixture';

const uri = process.env.VIZZY_TEST_MONGO ?? process.env.LIBRARY_TEST_MONGO;
if ((process.env.CI || process.env.REQUIRE_MIGRATION_DB) && !uri)
    throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');
function rehearsal(name: string, run: (db: Db) => Promise<void>) {
    test.skipIf(!uri)(
        name,
        async () => {
            const client = await MongoClient.connect(uri!);
            const db = client.db('compat_' + new ObjectId());
            try {
                await run(db);
            } finally {
                await db.dropDatabase();
                await client.close();
            }
        },
        30000
    );
}
const apply = (db: Db) => applyUpgrade(db, undefined, 'invite-only', fixtureRuntime);
const bytes = async (db: Db, name: string) =>
    BSON.serialize({ rows: await db.collection(name).find().sort({ _id: 1 }).toArray() });
rehearsal(
    'legacy audit history survives upgrade, interrupted index retirement and replay',
    async (db) => {
        const audits = db.collection('audits');
        const event = {
            createdAt: 1234,
            projectId: new ObjectId(),
            action: 'USER_ROLE_CHANGED',
            actorId: 'owner@example.test',
            changes: { role: 'editor' }
        };
        await audits.insertMany([
            { ...event, createdAt: new Date(1234) },
            { ...event, _version: 1 },
            { ...event, _version: 2 }
        ]);
        const name = 'audits_expireAt_ttl';
        await audits.createIndex({ expireAt: 1 }, { name, expireAfterSeconds: 1800 });
        const original = await bytes(db, 'audits');
        await assert.rejects(apply(db), /Unexpected audit expiry/);
        expect(await bytes(db, 'audits')).toEqual(original);
        await audits.dropIndex(name);
        await audits.createIndex({ expireAt: 1 }, { name, expireAfterSeconds: 0 });
        expect((await planUpgrade(db)).retireAuditExpiry).toBe(true);
        expect(await audits.indexExists(name)).toBe(true);
        await assert.rejects(
            applyUpgrade(db, undefined, 'invite-only', {
                ...fixtureRuntime,
                checkLocalLibrary: async (_db, _pin, applying) => {
                    if (applying) {
                        expect(await audits.indexExists(name)).toBe(false);
                        throw Error('interrupted media import');
                    }
                }
            }),
            /interrupted media import/
        );
        expect(await bytes(db, 'audits')).toEqual(original);
        expect((await apply(db)).retireAuditExpiry).toBe(false);
        expect(await audits.indexExists(name)).toBe(false);
        for (const doc of await audits.find().toArray())
            expect(doc).toMatchObject({ ...event, _version: 2 });
        const restored = await bytes(db, 'audits');
        await apply(db);
        expect(await bytes(db, 'audits')).toEqual(restored);
        await coordinateUpgrade(db, fixtureRuntime);
        await audits.createIndex({ expireAt: 1 }, { name, expireAfterSeconds: 0 });
        await assert.rejects(coordinateUpgrade(db, fixtureRuntime), /Legacy audit expiry/);
        await coordinateUpgrade(db, fixtureRuntime, { force: true });
        expect(await audits.indexExists(name)).toBe(false);
        await audits.createIndex({ createdAt: 1 }, { name: 'custom', expireAfterSeconds: 10 });
        await assert.rejects(coordinateUpgrade(db, fixtureRuntime), /custom audit expiry/);
        expect(await audits.indexExists('custom')).toBe(true);
    }
);

const layout = { columns: 2, rows: 1, screenWidth: 1920, screenHeight: 1080 };
async function fixture(db: Db, stageId = 'main') {
    const projectId = new ObjectId(),
        head = new ObjectId(),
        published = new ObjectId();
    const stage = { id: stageId, layout, headCommitId: head, publishedCommitId: published };
    const projects = db.collection('projects'),
        commits = db.collection('commits');
    await projects.insertOne({
        _id: projectId,
        _version: 2,
        defaultStageId: stageId,
        stages: [stage]
    });
    const content = { slides: [{ id: 'a', order: 0, name: 'A', layers: [] }] };
    const saved = { projectId, stageId, _version: 2, content, createdAt: 123, isAutoSave: false };
    await commits.insertMany([
        { ...saved, _id: published, isMutableHead: false },
        { ...saved, _id: head, parentId: published, isMutableHead: true }
    ]);
    return { projects, commits, projectId, head, published, stage };
}

for (const stage of ['main', 'wide'])
    rehearsal('legacy stage survives first open and save on ' + stage, async (db) => {
        const { commits, head, published, projectId } = await fixture(db, stage);
        if (stage === 'main')
            await commits.updateOne(
                { _id: head },
                { $set: { _version: 3 }, $unset: { stageId: '' } }
            );
        else {
            await commits.updateOne({ _id: head }, { $unset: { stageId: '' } });
            const before = await bytes(db, 'commits');
            await assert.rejects(apply(db), /Unknown commit format/);
            expect(await bytes(db, 'commits')).toEqual(before);
            await commits.updateOne({ _id: head }, { $set: { stageId: stage } });
        }
        const first = await apply(db);
        expect(first.failures).toEqual([]);
        expect(await commits.countDocuments({ stageId: stage, _version: 3 })).toBe(2);
        const repo = createCollections(db).commits;
        expect(
            (
                await repo.ensureMainHead(
                    String(projectId),
                    stage,
                    String(head),
                    'owner@example.test'
                )
            ).id
        ).toBe(String(head));
        const draft = await repo.readCanvasHead(String(head));
        await repo.updateSlides(head, draft!.content.slides, 0);
        expect((await repo.findById(published))!.stageId).toBe(stage);
        expect((await apply(db)).schemas.commits).toBe(0);
    });

rehearsal(
    'all historical background styles convert once, with no writes on ambiguous settings',
    async (db) => {
        const { commits, head, published } = await fixture(db);
        const styles = ['waves', 'particle', 'i-pattern', 'solid'] as const;
        const props = {
            backgroundColor: '#123456',
            atmosphereColor: '#204060',
            motifColor1: '#456789',
            motifColor2: '#987654',
            speedFactor: 0.5,
            noiseSeed: 42
        };
        const slides = styles.map((style, i) => ({
            id: 's' + i,
            order: i,
            name: style,
            layers: [{ ...props, type: 'background', backgroundType: style }]
        }));
        await commits.updateMany({}, { $set: { 'content.slides': slides } });
        await commits.updateOne(
            { _id: head },
            {
                $set: {
                    canvasCheckpoints: [{ slideId: 's0' }],
                    canvasHistory: 'history',
                    canvasIndex: 'index'
                }
            }
        );
        const path = 'content.slides.0';
        for (const [field, value] of [
            ['layers.0.config.visible', false],
            ['layers.0.noiseSeed', 123456],
            ['layers.1', slides[0].layers[0]],
            ['program', { kind: 'slide', name: 'Main' }]
        ] as const) {
            await commits.updateOne({ _id: head }, { $set: { [path + '.' + field]: value } });
            const before = await bytes(db, 'commits');
            await assert.rejects(apply(db), /Review background/);
            expect(await bytes(db, 'commits')).toEqual(before);
            await commits.updateOne({ _id: head }, { $set: { 'content.slides': slides } });
        }
        const plan = await planUpgrade(db);
        expect(plan.backgrounds.find((b) => b.id === String(head))?.invalidates).toEqual({
            checkpoints: 1,
            history: true,
            index: true
        });
        await apply(db);
        const row = await commits.findOne({ _id: head });
        expect(row!.content.slideSchema).toBe(2);
        expect(row!.contentRevision).toBe(1);
        expect(row!.canvasHistory).toBeUndefined();
        expect(row!.canvasIndex).toBeUndefined();
        expect(row!.canvasCheckpoints).toEqual([]);
        const repo = createCollections(db).commits;
        expect((await commits.findOne({ _id: published }))!.content.slides).toEqual(slides);
        for (const id of [head, published]) {
            const content = (await repo.readCanvasHead(String(id)))!.content;
            expect(content.slides.map((s) => s.program)).toEqual(
                styles.map((style) => ({ kind: 'builtin' as const, style, ...props }))
            );
        }
        const after = await bytes(db, 'commits');
        await apply(db);
        expect(await bytes(db, 'commits')).toEqual(after);
    }
);

rehearsal(
    'reject unreadable projected slides, layouts and version records before writing',
    async (db) => {
        const { commits, head, projects, projectId } = await fixture(db);
        await projects.updateOne({}, { $set: { 'stages.0.layout.columns': 0 } });
        await commits.updateOne(
            { _id: head },
            {
                $set: {
                    'content.slides.0.layers': [
                        { type: 'graph', numericId: 1 },
                        { type: 'video', url: 'incomplete' }
                    ],
                    'content.slides.0.program': { kind: 'slide', name: 'bad/name' }
                }
            }
        );
        await db.collection('versions').insertOne({
            _version: 1,
            projectId: String(projectId),
            snapshots: [],
            branch: '',
            sourceCommit: null
        });
        const before = await bytes(db, 'commits');
        const { failures } = await planUpgrade(db);
        for (const issue of [
            'Invalid layout',
            'Invalid saved version',
            'Retired graph',
            'Invalid slide metadata',
            'Invalid layer'
        ])
            expect(failures.join(' ')).toContain(issue);
        await assert.rejects(apply(db), /Invalid layout/);
        expect(await bytes(db, 'commits')).toEqual(before);
        expect(await db.collection('config').countDocuments()).toBe(0);
    }
);

rehearsal(
    'the shared apply entry point enforces site policy and gateway readiness before any writes',
    async (db) => {
        await fixture(db);
        const original = await bytes(db, 'projects');
        const config = db.collection('config');
        expect((await planUpgrade(db, undefined, fixtureRuntime)).registration.domains).toEqual([]);
        await assert.rejects(applyUpgrade(db, true, 'invite-only'), /resolved gateway/);
        for (const [key, value] of Object.entries({
            MAP_TILE_TIMEOUT_MS: 'bad',
            VIZZY_CLUSTER_PORT: '65536',
            SERVER_AUTH_SECRET: '',
            PORT: '90000',
            IMAGE_DEEP_ZOOM_WORKERS: '9',
            IMAGE_DEEP_ZOOM_NODE_ID: ''
        })) {
            const settings = {
                ...fixtureRuntime.settings,
                IMAGE_DEEP_ZOOM_UPLOADS_ENABLED: 'true',
                IMAGE_DEEP_ZOOM_NODE_ID: 'worker',
                [key]: value
            };
            await assert.rejects(
                applyUpgrade(db, true, 'imperial.ac.uk', { ...fixtureRuntime, settings }),
                new RegExp(key)
            );
        }
        expect(await config.countDocuments()).toBe(0);
        const rows = {
            'smtp.host': 'mail.example.test',
            'smtp.port': 587,
            'smtp.user': 'user',
            'smtp.from': 'user@example.test',
            'smtp.pass': 'test',
            'smtp.secure': 'false',
            'smtp.connectionTimeoutMs': -1
        };
        await config.insertMany(
            Object.entries(rows).map(([key, value]) => ({ key, value, version: 1 }))
        );
        const configBefore = await bytes(db, 'config');
        const result = await planUpgrade(db, 'invite-only', fixtureRuntime);
        expect(result.failures.join(' ')).toContain('smtp.secure');
        expect(result.failures.join(' ')).toContain('smtp.connectionTimeoutMs');
        await assert.rejects(apply(db), /smtp.secure/);
        expect(await bytes(db, 'projects')).toEqual(original);
        expect(await bytes(db, 'config')).toEqual(configBefore);
        expect(await db.collection('vizzyEditingHolds').countDocuments()).toBe(0);
    }
);

// A new collection or version must get an explicit historical baseline. Exercise
// the real persisted migration for every supported starting version, not just a
// schema constant or a migration function called in isolation.
rehearsal(
    'every registered collection migrates its full history and refuses future records',
    async (db) => {
        const collections = createCollections(db);
        const baseline: Record<keyof typeof collections, number> = {
            projects: 0,
            commits: 0,
            versions: 1,
            assets: 0,
            audits: 0,
            devices: 0,
            walls: 0,
            ydocs: 0,
            signageSlideshows: 0
        };
        expect(Object.keys(collections).sort()).toEqual(Object.keys(baseline).sort());
        const stage = { id: 'main', layout, headCommitId: null, publishedCommitId: null };
        for (const key of Object.keys(collections) as (keyof typeof collections)[]) {
            const repo = collections[key];
            const rows = db.collection(repo.collectionName);
            const supported = repo.currentVersion;
            const inputs = [];
            for (let v = baseline[key]; v <= supported; v++) {
                const common = {
                    _version: v,
                    createdAt: v ? 1234 : new Date(1234),
                    updatedAt: v ? 1234 : new Date(1234),
                    sentinel: {
                        id: new ObjectId(),
                        payload: new BSON.Binary(new Uint8Array([0, 128, 255]))
                    }
                };
                const fixture = {
                    projects:
                        v < 2
                            ? { headCommitId: null, publishedCommitId: null }
                            : {
                                  stages: [stage],
                                  defaultStageId: 'main',
                                  ...(v >= 3 ? { workspaceVersion: 1 } : {})
                              },
                    commits: {
                        projectId: new ObjectId(),
                        content: { slides: [] },
                        ...(v >= 3 ? { stageId: 'main' } : {})
                    },
                    versions: { branch: '', snapshots: [], sourceCommit: 'a'.repeat(40) },
                    assets: { url: 'test.jpg' },
                    audits: { action: 'STAGE_PUBLISHED' },
                    devices: { assignedAt: 1234 },
                    walls: { wallId: 'test-' + v },
                    ydocs: { scope: 'test-' + v, data: common.sentinel.payload },
                    signageSlideshows: {
                        layout,
                        entries: [],
                        enabled: false,
                        ...(v < 3 ? { targetWallIds: ['test'] } : { schedule: [] }),
                        ...(v >= 2 ? { draft: { entries: [], layout }, liveRevision: 1234 } : {})
                    }
                }[key];
                inputs.push({ ...common, ...fixture });
            }
            if (baseline[key] === 0) {
                const { _version: _ignore, ...absent } = inputs[0]!;
                await rows.insertOne(absent);
            }
            await rows.insertMany(inputs);
            const original = await bytes(db, repo.collectionName);
            const count = await rows.countDocuments({ _version: { $ne: supported } });
            expect(await repo.upgradeSchema()).toBe(count);
            expect(await bytes(db, repo.collectionName)).toEqual(original);
            expect(await repo.upgradeSchema(true)).toBe(count);
            const migrated = await bytes(db, repo.collectionName);
            expect(await repo.upgradeSchema(true)).toBe(0);
            expect(await bytes(db, repo.collectionName)).toEqual(migrated);
            const prior = BSON.deserialize(original).rows;
            const current = await rows.find().sort({ _id: 1 }).toArray();
            expect(current.length).toBe(prior.length);
            current.forEach((row, i) => {
                expect(row._version).toBe(supported);
                expect(row.createdAt).toBe(1234);
                expect(row.sentinel).toEqual(prior[i].sentinel);
                if (key === 'ydocs') expect(row.data).toEqual(prior[i].data);
            });
            const future = await rows.insertOne({ _version: supported + 1 });
            await assert.rejects(repo.upgradeSchema(true), /unsupported schema/);
            expect(await rows.findOne({ _id: future.insertedId })).toEqual({
                _id: future.insertedId,
                _version: supported + 1
            });
            // Replay the pre-upgrade BSON into an empty, separate collection.
            const rollback = db.collection('rollback_' + key);
            await rollback.insertMany(prior);
            expect(await bytes(db, rollback.collectionName)).toEqual(original);
        }
    }
);

rehearsal('simultaneous startup and a stale lease resume only the owned migration', async (db) => {
    const { head } = await fixture(db);
    const state = installation(db);
    const holds = db.collection<{ _id: string; reason: string }>('vizzyEditingHolds');
    await holds.insertOne({ _id: 'editing', reason: 'offline-upgrade-other' });
    const inspect = async () => (await planUpgrade(db, undefined, fixtureRuntime)).installation;
    expect((await inspect()).status).toBe('held');
    await assert.rejects(coordinateUpgrade(db, fixtureRuntime), /held/);
    expect(await state.countDocuments()).toBe(0);
    await holds.updateOne({}, { $set: { reason: 'installation-upgrade-dead' } });
    await state.insertOne({
        _id: 'studio',
        version: 0,
        target: 1,
        phase: 'applying',
        owner: 'dead',
        updatedAt: new Date(0),
        until: new Date(0)
    });
    await state.updateOne({}, { $set: { until: new Date(Date.now() + 60000) } });
    expect((await inspect()).status).toBe('active');
    await assert.rejects(apply(db), /already in progress/);
    await state.updateOne({}, { $set: { until: new Date(0) } });
    expect((await inspect()).status).toBe('resume');
    expect(await holds.countDocuments({ reason: 'installation-upgrade-dead' })).toBe(1);
    await Promise.all([1, 2, 3].map(() => coordinateUpgrade(db, fixtureRuntime)));
    expect(await state.countDocuments({ phase: 'ready', version: 7 })).toBe(1);
    expect(await holds.countDocuments()).toBe(0);
    expect(
        await db.collection('config').countDocuments({ key: 'auth.allowedDomains', value: [] })
    ).toBe(1);
    const before = await bytes(db, 'commits');
    await coordinateUpgrade(db, fixtureRuntime);
    expect(await bytes(db, 'commits')).toEqual(before);
    await db.collection('commits').updateOne({ _id: head }, { $set: { _version: 4 } });
    await assert.rejects(coordinateUpgrade(db, fixtureRuntime), /Unsupported schema/);
    await db.collection('commits').updateOne({ _id: head }, { $set: { _version: 3 } });
    await state.updateOne({}, { $set: { version: 8 } });
    expect((await inspect()).status).toBe('invalid');
    await assert.rejects(coordinateUpgrade(db, fixtureRuntime), /Unsupported installation/);
});
rehearsal(
    'interruption before verification leaves an unready installation and resumes without renumbering',
    async (db) => {
        const { published, commits } = await fixture(db);
        const stored = createCollections(db).commits;
        await assert.rejects(
            stored.publishRelease(String(published), async () => {}),
            /upgrade incomplete/
        );
        await assert.rejects(
            coordinateUpgrade(db, fixtureRuntime, {
                confirmStorage: async () => {
                    throw Error('disconnected');
                }
            }),
            /disconnected/
        );
        expect(await installation(db).findOne({})).toMatchObject({
            phase: 'blocked',
            mutated: true
        });
        const before = await bytes(db, 'commits');
        await coordinateUpgrade(db, fixtureRuntime);
        expect(await bytes(db, 'commits')).toEqual(before);
        expect((await commits.findOne({ _id: published }))?.releaseNumber).toBe(1);
        expect(await stored.publishRelease(String(published), async () => {})).toBe(1);
    }
);
rehearsal(
    'preflight projects live unbinding before reporting checkpoint and history loss',
    async (db) => {
        const { projectId, commits, head } = await fixture(db);
        await commits.updateOne(
            { _id: head },
            {
                $set: {
                    canvasHistory: [],
                    canvasIndex: {},
                    canvasCheckpoints: [{ slideId: 'a' }],
                    'content.slides.0.layers': [{ type: 'background', backgroundType: 'waves' }]
                }
            }
        );
        await db.collection('walls').insertOne({
            _version: 1,
            wallId: 'a',
            boundProjectId: projectId,
            boundCommitId: head,
            boundSlideId: 'a',
            boundSource: 'live'
        });
        expect((await planUpgrade(db)).backgrounds[0]).toMatchObject({
            action: 'moved',
            invalidates: { checkpoints: 1, index: true, history: true }
        });
        await apply(db);
        const moved = await commits.findOne({ _id: head });
        expect(moved?.canvasHistory).toBeUndefined();
        expect(moved?.canvasCheckpoints).toEqual([]);
        expect(moved?.content.slideSchema).toBe(2);
    }
);
rehearsal('partial restore and unusable destinations fail before data writes', async (db) => {
    const { projectId, published, head, commits, projects } = await fixture(db);
    await commits.updateOne({ _id: head }, { $set: { contentRevision: null } });
    await projects.updateOne({}, { $set: { 'stages.0.archivedAt': 1 } });
    await db.collection('walls').insertOne({
        _version: 1,
        wallId: 'a',
        boundProjectId: projectId,
        boundCommitId: published,
        boundSlideId: 'a',
        boundSource: 'gallery',
        layoutTemplate: { ...layout, columns: 7 }
    });
    await db.collection('versions').insertOne({
        _version: 1,
        projectId: new ObjectId().toHexString(),
        branch: '',
        snapshots: [],
        sourceCommit: 'b'.repeat(40)
    });
    await db.collection('user').insertOne({ role: 'admin' });
    await db.collection('config').insertOne({
        key: 'studio.recovery',
        scope: 'recovery',
        version: 1,
        encrypted: true,
        secret: encryptValue({ v: 2 }, fixtureRuntime.key)
    });
    const problems = (await planUpgrade(db, undefined, fixtureRuntime)).failures.join(' ');
    for (const issue of [
        'content revision',
        'default stage',
        'bound format',
        'Unknown project',
        'SMTP',
        'key ring'
    ])
        expect(problems).toContain(issue);
    const before = await bytes(db, 'commits');
    await assert.rejects(apply(db));
    expect(await bytes(db, 'commits')).toEqual(before);
});
rehearsal(
    'mixed BSON Date and numeric publication timestamps predict the same order as apply',
    async (db) => {
        const { published, projectId, commits } = await fixture(db);
        const second = new ObjectId();
        await commits.insertOne({ ...(await commits.findOne({ _id: published })), _id: second });
        for (const [id, createdAt] of [
            [published, new Date(1000)],
            [published, 3000],
            [second, 2000]
        ]) {
            await db.collection('audits').insertOne({
                action: 'STAGE_PUBLISHED',
                projectId,
                createdAt,
                changes: { publishedCommitId: String(id) }
            });
        }
        const predicted = await numberExistingReleases(db, false);
        expect(predicted.plan.map((r) => r.id)).toEqual([String(published), String(second)]);
        await apply(db);
        for (const row of predicted.plan)
            expect((await commits.findOne({ _id: new ObjectId(row.id) }))?.releaseNumber).toBe(
                row.releaseNumber
            );
    }
);

rehearsal(
    'main mutable publication freezes once for the stage, Gallery and signage while the editor retains its head',
    async (db) => {
        const projectId = new ObjectId(),
            head = new ObjectId(),
            earlier = new ObjectId();
        const layout = { columns: 2, rows: 1, screenWidth: 1920, screenHeight: 1080 };
        const content = {
            slides: [
                {
                    id: 'a',
                    name: 'A',
                    order: 0,
                    layers: [{ type: 'background', backgroundType: 'waves' }]
                }
            ]
        };
        await db.collection('projects').insertOne({
            _id: projectId,
            _version: 2,
            defaultStageId: 'main',
            stages: [{ id: 'main', layout, headCommitId: head, publishedCommitId: head }]
        });
        const commits = db.collection('commits');
        await commits.insertMany(
            [head, earlier].map((_id, i) => ({
                _id,
                projectId,
                stageId: 'main',
                createdAt: i + 1,
                _version: 3,
                content,
                isMutableHead: i === 0,
                isAutoSave: false
            }))
        );
        await db.collection('audits').insertMany(
            [earlier, head].map((id, i) => ({
                _version: 2,
                action: 'STAGE_PUBLISHED',
                changes: { publishedCommitId: String(id) },
                createdAt: i + 10
            }))
        );
        await db.collection('walls').insertMany(
            ['gallery', 'signage', 'live'].map((boundSource) => ({
                _version: 2,
                wallId: boundSource,
                boundSource,
                boundProjectId: String(projectId),
                boundCommitId: String(head),
                boundSlideId: 'a'
            }))
        );
        expect(await planUpgrade(db)).toMatchObject({
            failures: [],
            releases: 2,
            freezePublications: [String(head)]
        });
        expect(await commits.countDocuments()).toBe(2);
        await apply(db);
        const stage = (await db.collection('projects').findOne({}))!.stages[0];
        expect(String(stage.headCommitId)).toBe(String(head));
        const snapshot = stage.publishedCommitId;
        expect(String(snapshot)).not.toBe(String(head));
        expect(await commits.findOne({ _id: snapshot })).toMatchObject({
            content,
            legacyPublishedFrom: String(head),
            releaseNumber: 2,
            isMutableHead: false
        });
        const editor = await commits.findOne({ _id: head });
        expect(String(editor!.parentId)).toBe(String(snapshot));
        expect(editor!.content.slideSchema).toBe(2);
        expect(
            await db.collection('walls').countDocuments({ boundCommitId: String(snapshot) })
        ).toBe(2);
        expect(await db.collection('walls').countDocuments({ boundCommitId: null })).toBe(1);
        const saved = await bytes(db, 'commits');
        await apply(db);
        expect(await bytes(db, 'commits')).toEqual(saved);
    }
);

rehearsal(
    'ready marker cannot mask restored dangling publications, invalid markers or missing counters',
    async (db) => {
        const { commits, projects, head, published } = await fixture(db);
        const start = () => coordinateUpgrade(db, fixtureRuntime);
        await start();
        for (const value of ['4', [3], 2, null, -1, 1.2]) {
            await commits.updateOne({ _id: head }, { $set: { _version: value } });
            await assert.rejects(start(), /Unsupported schema/);
        }
        await commits.updateOne(
            { _id: head },
            { $set: { _version: 3, 'content.slideSchema': [2] } }
        );
        await assert.rejects(start(), /slide schema/);
        await commits.updateOne({ _id: head }, { $unset: { 'content.slideSchema': '' } });
        await projects.updateOne({}, { $set: { 'stages.0.publishedCommitId': new ObjectId() } });
        await assert.rejects(start(), /Unresolved reference/);
        await projects.updateOne({}, { $set: { 'stages.0.publishedCommitId': published } });
        await start();
        await db.collection('releaseSequences').deleteMany({});
        await assert.rejects(start(), /missing release counter/);
        expect(await db.collection('releaseSequences').countDocuments()).toBe(0);
    }
);

rehearsal(
    'completed bootstrap requires an administrator or outstanding verified claim, even with no accounts',
    async (db) => {
        const config = db.collection('config');
        const now = new Date().toISOString();
        await setupMail(db, now);
        const start = () => coordinateUpgrade(db, fixtureRuntime);
        const before = await bytes(db, 'config');
        await assert.rejects(start(), /first-admin claim/);
        expect(await bytes(db, 'config')).toEqual(before);
        const email = 'owner@outside.test';
        await config.insertOne({ key: 'bootstrap.firstAdminEmail', value: email });
        await assert.rejects(start(), /first-admin claim/);
        await config.insertOne({ key: 'bootstrap.smtpVerifiedAt', value: now });
        await start();
        await db.collection('user').insertOne({ email, role: 'user', permissionsVersion: 1 });
        await start();
        await db
            .collection('user')
            .insertOne({ email: 'another@outside.test', role: 'user', permissionsVersion: 1 });
        await assert.rejects(start(), /first-admin claim/);
        const users = db.collection('user');
        await users.updateOne({ email }, { $set: { role: 'admin', banned: true } });
        await assert.rejects(start(), /No usable administrator/);
        await users.updateOne({ email }, { $set: { banExpires: new Date(Date.now() + 60000) } });
        await assert.rejects(start(), /No usable administrator/);
        await users.updateOne({ email }, { $set: { banExpires: new Date(0) } });
        await start();
        await users.updateOne({ email }, { $unset: { banExpires: '' } });
        await assert.rejects(start(), /No usable administrator/);
        await users.updateOne({ email: 'another@outside.test' }, { $set: { role: 'admin' } });
        await start();
        expect((await users.findOne({ email }))?.banned).toBe(true);
        await users.updateOne({ email }, { $unset: { permissionsVersion: '' } });
        await assert.rejects(start(), /Unsupported permissions version/);
        await users.updateOne({ email }, { $set: { permissionsVersion: 1 } });
        expect((await config.findOne({ key: 'auth.allowedDomains' }))!.value).toEqual([]);
    }
);

rehearsal(
    'adopt queued legacy videos, require missing uploads and live owners to drain before cutover',
    async (db) => {
        const jobs = db.collection('jobs');
        const job = {
            type: 'process_video_asset',
            payload: { uploadId: 'clip', sourceExt: '.mov', sourceFilename: 'clip_raw.mov' },
            status: 'queued',
            nodeId: 'replaced-host',
            runAfter: new Date(0)
        };
        const { insertedId: _id } = await jobs.insertOne(job);
        const runtime = {
            ...fixtureRuntime,
            legacyMedia: async ({ name }: { name: string }, write: boolean) =>
                name === 'clip_raw.mov' && (write ? 'media:local' : true)
        };
        const start = () => coordinateUpgrade(db, runtime);
        expect((await planUpgrade(db, undefined, runtime)).failures.join(' ')).toContain(
            'Drain legacy media job'
        );
        await db.collection('assets').insertOne({ _version: 1, url: 'clip.mp4' });
        await jobs.updateOne(
            { _id },
            { $set: { status: 'running', leaseUntil: new Date(Date.now() + 60000) } }
        );
        await assert.rejects(start(), /Drain legacy media job/);
        await jobs.updateOne({ _id }, { $set: { leaseUntil: new Date(0) } });
        expect((await planUpgrade(db, undefined, runtime)).legacyJobs[0]?.action).toBe('adopt');
        expect((await jobs.findOne({ _id }))!.nodeId).toBe('replaced-host');
        await start();
        expect(await jobs.findOne({ _id })).toMatchObject({
            status: 'queued',
            nodeId: 'media:local',
            payload: { pooled: true, keepOriginal: true }
        });
        expect((await planUpgrade(db, undefined, runtime)).legacyJobs).toEqual([]);
    }
);

rehearsal(
    'ready restart refuses missing, foreign or cyclic visual ancestors without editing history',
    async (db) => {
        const { commits, head, published } = await fixture(db);
        const other = await fixture(db);
        const start = () => coordinateUpgrade(db, fixtureRuntime);
        await start();
        for (const [id, reason] of [
            [new ObjectId(), /Missing parent/],
            [other.head, /different project/],
            [head, /Cycle/]
        ] as const) {
            await commits.updateOne({ _id: published }, { $set: { mergeParentId: id } });
            const prior = await bytes(db, 'commits');
            await assert.rejects(start(), reason);
            expect(await bytes(db, 'commits')).toEqual(prior);
        }
        await commits.updateOne({ _id: published }, { $unset: { mergeParentId: '' } });
        await start();
    }
);

rehearsal(
    'absent repository and workspace markers migrate initially but fail on a ready restore',
    async (db) => {
        const { head, commits, projects } = await fixture(db);
        const start = () => coordinateUpgrade(db, fixtureRuntime);
        await commits.updateOne({ _id: head }, { $unset: { _version: '' } });
        await start();
        await start();
        for (const [rows, field, version] of [
            [projects, '_version', 3],
            [projects, 'workspaceVersion', 1],
            [commits, '_version', 3]
        ] as const) {
            await rows.updateOne({}, { $unset: { [field]: '' } });
            const before = await bytes(db, rows.collectionName);
            await assert.rejects(start(), /Unsupported (schema|workspaceVersion)/);
            expect(await bytes(db, rows.collectionName)).toEqual(before);
            await rows.updateOne({ [field]: { $exists: false } }, { $set: { [field]: version } });
        }
        await start();
    }
);

rehearsal(
    'ready restart checks slide layers and pending background work without rewriting snapshots',
    async (db) => {
        const { commits, published, head } = await fixture(db);
        const start = () => coordinateUpgrade(db, fixtureRuntime);
        const layer = { type: 'background', backgroundType: 'waves' };
        const change = async (id: ObjectId, entry: object) =>
            commits.updateOne({ _id: id }, { $set: { 'content.slides.0.layers': [entry] } });
        await start();
        await change(published, layer);
        await start();
        const snapshot = await commits.findOne({ _id: published });
        for (const [entry, reason] of [
            [{ type: 'unrecognized' }, /Invalid layer/],
            [layer, /requires conversion/],
            [{ ...layer, config: { visible: false } }, /requires review/]
        ] as const) {
            await change(head, entry);
            const original = await bytes(db, 'commits');
            await assert.rejects(start(), reason);
            expect(await bytes(db, 'commits')).toEqual(original);
        }
        await change(head, layer);
        await coordinateUpgrade(db, fixtureRuntime, { force: true });
        await start();
        expect(await commits.findOne({ _id: published })).toEqual(snapshot);
        expect((await commits.findOne({ _id: head }))?.content.slides[0].program.style).toBe(
            'waves'
        );
        await change(published, { type: 'broken' });
        await assert.rejects(start(), /Invalid layer/);
    }
);

rehearsal(
    'missing registration on an upgraded site never becomes open registration',
    async (db) => {
        await setupMail(db, new Date().toISOString());
        await db.collection('user').insertOne({ email: 'owner@outside.test', role: 'admin' });
        const site = {
            ...fixtureRuntime,
            settings: { ...fixtureRuntime.settings, VITE_BASE_URL: 'https://wall.imperial.ac.uk' }
        };
        await coordinateUpgrade(db, site);
        const config = db.collection('config');
        await config.deleteOne({ key: 'auth.allowedDomains' });
        for (const version of [7, 6, 5, 1]) {
            await installation(db).updateOne({}, { $set: { version, target: version } });
            for (const force of [false, true]) {
                await assert.rejects(
                    coordinateUpgrade(db, site, { force, registration: 'imperial.ac.uk' }),
                    /Missing registration policy/
                );
                expect(await config.countDocuments({ key: 'auth.allowedDomains' })).toBe(0);
            }
        }
        await config.insertOne({ key: 'auth.allowedDomains', value: [], version: 1 });
        await coordinateUpgrade(db, site);
        expect((await config.findOne({ key: 'auth.allowedDomains' }))!.value).toEqual([]);
    }
);

rehearsal(
    'ready restore refuses unpaired historical snapshots until coordinated repair',
    async (db) => {
        const { commits, published } = await fixture(db);
        const original = await commits.findOne({ _id: published });
        await coordinateUpgrade(db, fixtureRuntime);
        const earlier = new ObjectId();
        await commits.insertOne({ ...original, _id: earlier, _version: 3, createdAt: 10 });
        await commits.updateOne({ _id: published }, { $set: { parentId: earlier } });
        const before = await bytes(db, 'commits');
        await assert.rejects(coordinateUpgrade(db, fixtureRuntime), /Unpaired historical snapshot/);
        expect(await bytes(db, 'commits')).toEqual(before);
        await coordinateUpgrade(db, fixtureRuntime, { force: true });
        const repaired = await commits.findOne({ _id: earlier });
        expect(repaired?.versionId).toBeString();
        expect(repaired?.sourceNotRecorded).toBe(true);
        await coordinateUpgrade(db, fixtureRuntime);
        expect((await commits.findOne({ _id: earlier }))?.versionId).toBe(repaired?.versionId);
    }
);

rehearsal('structured media failures are validated even without legacy flags', async (db) => {
    await coordinateUpgrade(db, fixtureRuntime);
    const assets = db.collection('assets');
    const valid = { code: 'timeout', at: 123, jobId: String(new ObjectId()) };
    const id = new ObjectId();
    await assets.insertOne({ _id: id, _version: 2, url: 'sample.mp4', mediaFailure: valid });
    await coordinateUpgrade(db, fixtureRuntime);
    for (const invalid of [
        { code: 'future-code' },
        { jobId: 'invalid' },
        { at: -1 },
        { at: 'today' }
    ]) {
        await assets.updateOne({ _id: id }, { $set: { mediaFailure: { ...valid, ...invalid } } });
        const before = await bytes(db, 'assets');
        expect((await planUpgrade(db, undefined, fixtureRuntime)).failures.join(' ')).toContain(
            'Invalid media failure'
        );
        await assert.rejects(coordinateUpgrade(db, fixtureRuntime), /Invalid media failure/);
        expect(await bytes(db, 'assets')).toEqual(before);
    }
});

rehearsal('a partial restore never initializes a missing storage destination again', async (db) => {
    await coordinateUpgrade(db, fixtureRuntime);
    const config = db.collection('config');
    expect((await config.deleteOne({ key: 'storage.destination' })).deletedCount).toBe(1);
    for (const force of [false, true])
        await assert.rejects(
            coordinateUpgrade(db, fixtureRuntime, { force }),
            /Missing storage destination/
        );
    expect((await planUpgrade(db, undefined, fixtureRuntime)).failures.join(' ')).toContain(
        'Missing storage destination'
    );
    expect(await config.countDocuments({ key: 'storage.destination' })).toBe(0);
});

rehearsal(
    'upgrade a pinned version one installation without mutating future nested schemas',
    async (db) => {
        await coordinateUpgrade(db, fixtureRuntime);
        const state = installation(db),
            assets = db.collection('assets');
        await state.updateOne({}, { $set: { version: 1, target: 1 } });
        const id = new ObjectId();
        await assets.insertOne({
            _id: id,
            _version: 1,
            url: 'zoom.tif',
            deepZoom: { schemaVersion: 2, width: 32, height: 32, status: 'failed', error: 'legacy' }
        });
        const before = await bytes(db, 'assets');
        await assert.rejects(coordinateUpgrade(db, fixtureRuntime), /Unsupported Deep Zoom/);
        expect(await bytes(db, 'assets')).toEqual(before);
        await assets.updateOne({ _id: id }, { $set: { 'deepZoom.schemaVersion': 1 } });
        await coordinateUpgrade(db, fixtureRuntime);
        expect(await assets.findOne({ _id: id })).toMatchObject({
            _version: 2,
            deepZoom: { status: 'queued' },
            mediaFailure: { code: 'unknown' }
        });
        expect(await state.findOne({})).toMatchObject({ phase: 'ready', version: 7, target: 7 });
        await assets.updateOne({ _id: id }, { $set: { 'deepZoom.schemaVersion': 2 } });
        await assert.rejects(coordinateUpgrade(db, fixtureRuntime), /Unsupported Deep Zoom/);
    }
);

rehearsal(
    'version schema 1 acquires permanent project numbering without guessing settings on restart',
    async (db) => {
        const { projectId, published, commits } = await fixture(db);
        const version = new ObjectId();
        const versions = db.collection('versions');
        await commits.updateOne({ _id: published }, { $set: { versionId: String(version) } });
        await versions.insertOne({
            _id: version,
            _version: 1,
            projectId: String(projectId),
            branch: '',
            kind: 'save',
            createdAt: 123,
            snapshots: [{ stageId: 'main', commitId: String(published) }],
            sourceCommit: null,
            build: { status: 'passed' }
        });
        expect((await planUpgrade(db)).unnumberedVersions).toBe(1);
        expect(await db.collection('versionSequences').countDocuments()).toBe(0);
        await apply(db);
        expect(await versions.findOne({ _id: version })).toMatchObject({
            _version: 2,
            number: 1,
            parents: [],
            legacyNumbers: [{ stageId: 'main', number: 1 }],
            configuration: null,
            sourceCommit: null
        });
        const saved = await bytes(db, 'versions');
        await apply(db);
        expect(await bytes(db, 'versions')).toEqual(saved);
        await db.collection('versionSequences').deleteMany({});
        await assert.rejects(apply(db), /Missing or stale version sequence/);
        expect(await bytes(db, 'versions')).toEqual(saved);
    }
);

rehearsal(
    'a ready installation 2 automatically upgrades paired history to installation 7 once',
    async (db) => {
        await coordinateUpgrade(db, fixtureRuntime);
        const state = installation(db);
        await state.updateOne({}, { $set: { version: 2, target: 2 } });
        const { projectId, commits, published } = await fixture(db);
        const version = new ObjectId();
        await commits.updateOne({ _id: published }, { $set: { versionId: String(version) } });
        await db.collection('versions').insertOne({
            _id: version,
            _version: 1,
            projectId: String(projectId),
            sourceCommit: null,
            branch: '',
            kind: 'save',
            createdAt: 40,
            snapshots: [{ stageId: 'main', commitId: String(published) }],
            build: { status: 'passed' }
        });
        await coordinateUpgrade(db, fixtureRuntime);
        expect(await state.findOne({})).toMatchObject({ version: 7, target: 7, phase: 'ready' });
        const snapshot = await bytes(db, 'versions');
        await coordinateUpgrade(db, fixtureRuntime);
        expect(await bytes(db, 'versions')).toEqual(snapshot);
        expect(await db.collection('versions').findOne({ _id: version })).toMatchObject({
            _version: 2,
            number: 1,
            configuration: null
        });
    }
);

rehearsal(
    'older snapshots gain permanent history without inventing source, ancestry or format siblings',
    async (db) => {
        const { projects, commits, projectId, stage, published, head } = await fixture(db);
        const other = new ObjectId(),
            earlier = new ObjectId();
        await projects.updateOne(
            { _id: projectId },
            {
                $set: {
                    stages: [
                        stage,
                        { ...stage, id: 'second', headCommitId: other, publishedCommitId: null }
                    ]
                }
            }
        );
        const original = await commits.findOne({ _id: published });
        await commits.insertMany([
            { ...original, _id: other, stageId: 'second', isMutableHead: true },
            { ...original, _id: earlier, createdAt: 99 }
        ]);
        await commits.updateOne({ _id: published }, { $set: { parentId: earlier } });
        expect((await planUpgrade(db, undefined, fixtureRuntime)).history.unpaired).toEqual([
            { project: String(projectId), count: 2 }
        ]);
        await apply(db);
        const versions = db.collection('versions');
        const rows = await versions.find().sort({ number: 1 }).toArray();
        expect(rows).toHaveLength(2);
        expect(rows[0]).toMatchObject({
            kind: 'migrated',
            number: 1,
            sourceNotRecorded: true,
            sourceCommit: null,
            configuration: null,
            build: { status: 'historical' },
            snapshots: [{ stageId: 'main', commitId: String(earlier) }]
        });
        expect(rows[1]).toMatchObject({
            number: 2,
            build: { status: 'passed' },
            parents: [String(rows[0]!._id)]
        });
        expect(await projects.findOne({ _id: projectId })).toMatchObject({
            formatReview: { schema: 1, formats: ['main', 'second'] }
        });
        await projects.updateOne(
            { _id: projectId },
            { $set: { collaborators: [{ role: 'owner', email: 'owner@example.test' }] } }
        );
        const acknowledge = (by: string, formats = ['main', 'second']) =>
            db.client.withSession((session) =>
                session.withTransaction(() =>
                    createCollections(db).projects.confirmFormats(
                        String(projectId),
                        formats,
                        by,
                        session
                    )
                )
            );
        const review = { schema: 1, formats: ['main', 'second'] };
        for (const formatReview of [
            { schema: 1 },
            { ...review, schema: [1, 2] },
            { ...review, schema: 2 },
            { ...review, formats: [] },
            { ...review, formats: ['main', 'main'] },
            { ...review, formats: ['missing'] },
            { ...review, formats: [[]] },
            { ...review, by: 'owner@example.test' },
            { ...review, at: 42 },
            { ...review, by: ' ', at: 42 },
            { ...review, by: 'owner@example.test', at: 1.2 }
        ]) {
            await projects.updateOne({ _id: projectId }, { $set: { formatReview } });
            expect((await planUpgrade(db, undefined, fixtureRuntime)).failures).toContain(
                'Unsupported format review on ' + projectId
            );
            expect(await acknowledge('owner@example.test')).toBe(false);
        }
        await projects.updateOne({ _id: projectId }, { $set: { formatReview: review } });
        expect(await acknowledge('someone@example.test')).toBe(false);
        expect(await acknowledge('owner@example.test', ['main', 'other'])).toBe(false);
        expect(await acknowledge('owner@example.test')).toBe(true);
        expect(await acknowledge('owner@example.test')).toBe(false);
        expect((await commits.findOne({ _id: head }))?.versionId).toBeUndefined();
        expect((await commits.findOne({ _id: published }))?.content.slides).toEqual(
            original?.content.slides
        );
        await apply(db);
        expect(await versions.find().sort({ number: 1 }).toArray()).toEqual(rows);
        await commits.updateOne({ _id: earlier }, { $unset: { sourceNotRecorded: '' } });
        await assert.rejects(apply(db), /historical provenance/);
    }
);

rehearsal(
    'a recorded release pin is the only source evidence for a migrated snapshot',
    async (db) => {
        const { projectId, published } = await fixture(db);
        const source = 'a'.repeat(40);
        await db
            .collection<{
                _id: string;
                project: string;
                stage: string;
                source: string;
                artifact: string;
            }>('workspaceReleases')
            .insertOne({
                _id: String(published),
                project: String(projectId),
                stage: 'main',
                source,
                artifact: 'bundle'
            });
        const now = new Date().toISOString();
        await setupMail(db, now);
        await db.collection('config').insertMany([
            { key: 'bootstrap.firstAdminEmail', value: 'owner@outside.test' },
            { key: 'bootstrap.smtpVerifiedAt', value: now }
        ]);
        const migrate = () =>
            applyUpgrade(db, true, 'invite-only', {
                ...fixtureRuntime,
                verifyWorkspace: async (_db, id, sources, pins) => {
                    expect(id).toBe(String(projectId));
                    expect(sources).toEqual([source]);
                    expect(pins).toHaveLength(1);
                    expect(pins[0]).toMatchObject({ source, artifact: 'bundle' });
                }
            });
        await migrate();
        expect(
            await db.collection('versions').findOne({ projectId: String(projectId) })
        ).toMatchObject({
            sourceCommit: source,
            sourceNotRecorded: false,
            build: { status: 'passed' }
        });
        await migrate();
        expect(await db.collection('versions').countDocuments()).toBe(1);
    }
);

async function setupMail(db: Db, now: string) {
    const config = db.collection('config');
    await config.insertMany(
        Object.entries({
            'auth.allowedDomains': [],
            'bootstrap.completedAt': now,
            'smtp.host': 'mail',
            'smtp.port': 1025,
            'smtp.user': 'local',
            'smtp.pass': 'local',
            'smtp.from': 'test@example.test'
        }).map(([key, value]) => ({ key, value, version: 1 }))
    );
}

rehearsal(
    'upgrade separates duplicate drafts without inventing snapshots or losing shared settings',
    async (db) => {
        const { projectId, commits, head } = await fixture(db);
        const original = await commits.findOne({ _id: head });
        assert(original);
        const project = String(projectId),
            branch = 'b'.repeat(32),
            scope = project + ':' + branch;
        const heads = db.collection<{ _id: string; [field: string]: unknown }>('workspaceHeads');
        const copy = (updatedAt: number, workspaceBranch?: string) => ({
            ...original,
            _id: new ObjectId(),
            updatedAt,
            ...(workspaceBranch ? { workspaceBranch } : {}),
            content: { slides: [{ id: 'a', order: 0, name: 'Draft ' + updatedAt, layers: [] }] }
        });
        const [older, newer, unassigned] = [copy(15, branch), copy(25, branch), copy(40)];
        await commits.insertMany([older, newer, unassigned]);
        for (const [id, refresh] of [
            [project, 60],
            [scope, 120]
        ] as const) {
            await heads.insertOne({
                _id: id,
                version: 7,
                commit: '',
                pack: '',
                dirty: true,
                files: [{ path: 'test.ts', hash: 'a'.repeat(64), size: refresh }],
                ...(id === scope ? { refName: 'example', gitHidden: true } : {})
            });
            await db.collection('config').insertOne({
                scope: 'workspace',
                projectId: id,
                key: 'workspace.' + id,
                value: { sdk: 1, schedules: { refresh } },
                version: 2,
                encrypted: false
            });
        }
        const plan = await planUpgrade(db, undefined, fixtureRuntime);
        expect(plan.recoverDrafts).toHaveLength(2);
        expect(await heads.countDocuments()).toBe(2);
        await apply(db);
        for (const [row, previous, refresh] of [
            [older, scope, 120],
            [unassigned, project, 60]
        ] as const) {
            const key = '00000000' + row._id,
                id = project + ':' + key;
            expect(await commits.findOne({ _id: row._id })).toMatchObject({
                workspaceBranch: key,
                isMutableHead: true,
                content: row.content,
                parentId: original.parentId
            });
            expect(await heads.findOne({ _id: id })).toMatchObject({
                refName: 'legacy-' + row._id,
                files: [{ size: refresh }],
                dirty: true,
                ...(previous === scope ? { gitHidden: true } : {})
            });
            expect(await db.collection('config').findOne({ projectId: id })).toMatchObject({
                value: { sdk: 1, schedules: { refresh } }
            });
            expect(
                await db
                    .collection('workspaceActivity')
                    .countDocuments({ event: 'BRANCH_MIGRATED', previous })
            ).toBe(1);
        }
        expect(await commits.findOne({ _id: newer._id })).toMatchObject({
            workspaceBranch: branch,
            isMutableHead: true,
            content: newer.content
        });
        expect(await commits.countDocuments({ isMutableHead: true })).toBe(4);
        expect(await commits.indexExists('one_working_copy_per_branch')).toBe(true);
        const before = await bytes(db, 'workspaceHeads');
        expect((await apply(db)).recoverDrafts).toHaveLength(0);
        expect(await bytes(db, 'workspaceHeads')).toEqual(before);
    }
);

rehearsal(
    'installation 5 promotes implicit refs and freezes inherited settings once',
    async (db) => {
        await coordinateUpgrade(db, fixtureRuntime);
        const { projectId } = await fixture(db),
            project = String(projectId);
        const heads = db.collection<{ _id: string; [k: string]: unknown }>('workspaceHeads');
        const key = 'c'.repeat(32),
            id = project + ':' + key;
        await heads.insertOne({
            _id: id,
            version: 3,
            dirty: false,
            files: [],
            pack: '',
            commit: ''
        });
        const config = db.collection('config'),
            value = { sdk: 1, schedules: { update: 80 } };
        await config.insertOne({
            scope: 'workspace',
            projectId: project,
            key: 'workspace.' + project,
            value,
            version: 3,
            encrypted: false
        });
        await installation(db).updateOne({}, { $set: { version: 5, target: 5 } });
        expect((await planUpgrade(db, undefined, fixtureRuntime)).renameExperiments).toMatchObject([
            { id, name: 'legacy-' + key }
        ]);
        await coordinateUpgrade(db, fixtureRuntime);
        expect(await heads.findOne({ _id: id })).toMatchObject({
            refName: 'legacy-' + key,
            version: 4
        });
        await config.updateOne({ projectId: project }, { $set: { 'value.schedules.update': 140 } });
        expect((await apply(db)).renameExperiments).toEqual([]);
        expect(await config.findOne({ projectId: id })).toMatchObject({ value, version: 1 });
        expect(
            await db
                .collection('workspaceActivity')
                .countDocuments({ event: 'BRANCH_MIGRATED', previous: 'stage-' + key })
        ).toBe(1);
    }
);

rehearsal(
    'personal Git refusal guidance excludes other actors and private audit metadata',
    async (db) => {
        const projectId = new ObjectId(),
            actorId = 'user:author@example.test',
            action = 'workspace.git';
        const audits = createCollections(db).audits;
        const latest = () => audits.lastGitRefusal(String(projectId), 'Author@example.test');
        const createdAt = Date.now(),
            advice = 'Use an experiment.',
            branch = 'main';
        const event = {
            projectId,
            actorId,
            action,
            reasonCode: 'GIT_REF_REFUSED',
            createdAt,
            _version: 2,
            executionContext: { details: { advice, branch, tokenId: 'private' } }
        };
        await db.collection('audits').insertMany([
            { ...event, projectId: new ObjectId() },
            { ...event, actorId: 'user:other@example.test' },
            { ...event, createdAt: createdAt - 86400001 },
            { ...event, reasonCode: 'OTHER' }
        ]);
        expect(await latest()).toBeNull();
        await db.collection('audits').insertOne(event);
        expect(await latest()).toEqual({ createdAt, advice, branch });
    }
);

rehearsal(
    'unbound walls and nested room versions are checked on upgrade, restart and binding writes',
    async (db) => {
        const walls = db.collection('walls');
        const wallId = 'test-room';
        await walls.insertOne({ wallId, name: 'Test', layoutTemplate: { ...layout, columns: 0 } });
        const start = () => coordinateUpgrade(db, fixtureRuntime, { registration: 'invite-only' });
        expect((await planUpgrade(db, 'invite-only', fixtureRuntime)).failures.join(' ')).toContain(
            'Invalid wall layout'
        );
        await assert.rejects(start(), /Invalid wall layout/);
        await walls.updateOne({ wallId }, { $set: { layoutTemplate: layout } });
        await start();
        const repo = createCollections(db).walls;
        const room = roomTransition({}, null, 'operator');
        const future = { ...room, v: 2 };
        for (const bad of [
            { room: future },
            { room: { ...room, v: [1] } },
            { room: { v: 1 } },
            { roomHistory: [room, future] },
            { roomHistory: [null] },
            { roomHistory: {} },
            { room: { ...room, current: {} } }
        ]) {
            await walls.updateOne({ wallId }, { $set: { room: null, roomHistory: [], ...bad } });
            const before = await bytes(db, 'walls');
            await assert.rejects(start(), /roomHistory/);
            expect((await planUpgrade(db, undefined, fixtureRuntime)).failures.join(' ')).toContain(
                'roomHistory'
            );
            expect(await repo.changeBinding(wallId, 0, null)).toBeFalse();
            expect(await bytes(db, 'walls')).toEqual(before);
        }
        await walls.updateOne(
            { wallId },
            { $set: { room, roomHistory: [room], layoutTemplate: { ...layout, rows: 0 } } }
        );
        await assert.rejects(start(), /Invalid wall layout/);
        await walls.updateOne({ wallId }, { $set: { layoutTemplate: null } });
        await start();
        expect(await repo.changeBinding(wallId, 0, null, undefined, room)).toBeTrue();
    }
);

rehearsal(
    'configuration validation accepts legacy counters and rejects damaged rows on restart',
    async (db) => {
        const config = db.collection('config');
        await config.insertOne({ key: 'legacy-setting', value: false });
        await coordinateUpgrade(db, fixtureRuntime);
        const key = 'workspace-inputs.catalog';
        const item = { name: 'ticker', url: 'wss://example.test' };
        await config.insertOne({ key, value: [item], version: 1 });
        await coordinateUpgrade(db, fixtureRuntime);
        for (const value of [
            null,
            {},
            [item, item],
            [{ ...item, url: 'https://example.test' }],
            [{ ...item, subscribe: 42 }]
        ]) {
            await config.updateOne({ key }, { $set: { value } });
            await assert.rejects(
                coordinateUpgrade(db, fixtureRuntime),
                /Invalid workspace-inputs.catalog/
            );
        }
        await config.updateOne({ key }, { $set: { value: [] } });
        for (const version of [0, -1, 1.5, null, '1', [1], Number.MAX_SAFE_INTEGER]) {
            await config.updateOne({ key }, { $set: { version } });
            await assert.rejects(
                coordinateUpgrade(db, fixtureRuntime),
                /Invalid configuration version/
            );
        }
        await config.updateOne({ key }, { $set: { version: 2, encrypted: 'false' } });
        await assert.rejects(coordinateUpgrade(db, fixtureRuntime), /Invalid encryption flag/);
        await config.deleteOne({ key });
        const grant = 'workspace-input.' + new ObjectId() + '.ticker';
        await config.insertOne({ key: grant, value: 'broken' });
        await assert.rejects(coordinateUpgrade(db, fixtureRuntime), /Invalid workspace-input/);
        await config.updateOne({ key: grant }, { $set: { value: false } });
        await coordinateUpgrade(db, fixtureRuntime);
    }
);
