import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { MongoClient, ObjectId } from 'mongodb';

import { encryptValue } from '../configEnvelope';
import { destinationId } from '../storageDestination';
import { ProjectsCollection, createCollections, numberExistingReleases } from './index';
import { coordinateUpgrade } from './installationUpgrade';
import { applyUpgrade as applyChecked, planUpgrade } from './upgrade';
import { fixtureRuntime } from './upgradeFixture';
const applyUpgrade = (
    db: Parameters<typeof applyChecked>[0],
    compact = true,
    registration = 'invite-only',
    runtime: Parameters<typeof applyChecked>[3] = fixtureRuntime
) => applyChecked(db, compact, registration, runtime);

const layout = { columns: 2, rows: 1, screenWidth: 1920, screenHeight: 1080 };
const uri = process.env.VIZZY_TEST_MONGO ?? process.env.LIBRARY_TEST_MONGO;
test.skipIf(!uri)(
    'first writes upgrade, repair and fence project and signage schemas',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('upgrade_' + crypto.randomUUID().replaceAll('-', ''));
        try {
            const { projects, signageSlideshows } = createCollections(db);
            const rows = db.collection('projects');
            const insert = async (version: number) =>
                (await rows.insertOne({ _version: version, stages: [{ id: 'main' }] })).insertedId;
            class MissingStep extends ProjectsCollection {
                protected readonly migrations = {};
            }
            const direct = await insert(2);
            await assert.rejects(
                new MissingStep(db).update(direct, { name: 'unsafe' }),
                /missing migration/
            );
            expect(await rows.findOne({ _id: direct })).toEqual({
                _id: direct,
                _version: 2,
                stages: [{ id: 'main' }]
            });
            await projects.update(direct, { name: 'updated' });
            expect(await rows.findOne({ _id: direct })).toMatchObject({
                _version: 3,
                workspaceVersion: 1,
                name: 'updated'
            });
            const stage = await insert(2);
            const head = new ObjectId();
            await Promise.all([
                projects.setStageHeadCommit(String(stage), 'main', String(head)),
                projects.update(stage, { name: 'edited' })
            ]);
            expect(await rows.findOne({ _id: stage })).toMatchObject({
                _version: 3,
                workspaceVersion: 1,
                name: 'edited',
                stages: [{ headCommitId: head, id: 'main' }]
            });
            await insert(3);
            expect(await projects.upgradeSchema()).toBe(1);
            expect(await projects.upgradeSchema(true)).toBe(1);
            expect(await projects.upgradeSchema(true)).toBe(0);
            const future = await insert(4);
            await assert.rejects(projects.update(future, { name: 'unsafe' }), /unsupported schema/);
            expect(await rows.findOne({ _id: future })).toEqual({
                _id: future,
                _version: 4,
                stages: [{ id: 'main' }]
            });
            const loop = await db
                .collection('signageSlideshows')
                .insertOne({ _version: 1, updatedAt: 22, entries: [] });
            await signageSlideshows.writeIf(
                String(loop.insertedId),
                { updatedAt: 22 },
                { updatedAt: 33 }
            );
            expect(
                await db.collection('signageSlideshows').findOne({ _id: loop.insertedId })
            ).toMatchObject({
                _version: 3,
                liveRevision: 22,
                updatedAt: 33,
                schedule: [],
                draft: { entries: [], schedule: [] }
            });
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);

test.skipIf(!uri)(
    'preflight refuses writes, numbers before compaction and resumes safely',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('offline_' + crypto.randomUUID().replaceAll('-', ''));
        try {
            const projectId = new ObjectId(),
                published = new ObjectId(),
                historical = new ObjectId(),
                head = new ObjectId();
            const project = {
                _id: projectId,
                _version: 2,
                defaultStageId: 'main',
                stages: [{ id: 'main', layout, publishedCommitId: published, headCommitId: head }]
            };
            await db.collection('projects').insertOne({ ...project });
            const content = {
                slides: [
                    {
                        id: 'title',
                        order: 0,
                        name: 'Title',
                        layers: [{ type: 'background', backgroundType: 'solid' }]
                    }
                ]
            };
            await db.collection('commits').insertMany(
                [historical, published, head].map((_id, i) => ({
                    _id,
                    projectId,
                    stageId: 'main',
                    createdAt: i + 2,
                    content,
                    _version: 3,
                    isMutableHead: _id === head
                }))
            );
            await db.collection('audits').insertOne({
                _version: 2,
                createdAt: 1,
                action: 'STAGE_PUBLISHED',
                changes: { publishedCommitId: String(historical) }
            });
            await db.collection('walls').insertOne({
                _version: 2,
                wallId: 'broken',
                boundProjectId: String(projectId),
                boundSource: 'gallery'
            });
            await assert.rejects(applyUpgrade(db), /Incomplete binding/);
            expect(await db.collection('projects').findOne({})).toEqual(project);
            await db.collection('walls').deleteOne({ wallId: 'broken' });
            expect(await planUpgrade(db)).toMatchObject({
                releases: 2,
                protectedBackgrounds: 2,
                workingCopies: 1
            });
            const first = await applyUpgrade(db);
            expect(first).toMatchObject({ releases: 0, workingCopies: 0 });
            const compacted = await applyUpgrade(db, true);
            expect(compacted.workingCopies).toBe(0);
            expect(await applyUpgrade(db, true)).toEqual(compacted);
            expect(await db.collection('commits').findOne({ _id: historical })).toMatchObject({
                releaseNumber: 1,
                content
            });
            expect(await db.collection('commits').findOne({ _id: published })).toMatchObject({
                releaseNumber: 2,
                content
            });
            expect(await db.collection('commits').findOne({ _id: head })).toMatchObject({
                contentRevision: 1,
                content: { slideSchema: 2 }
            });
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    },
    30000
);

test.skipIf(!uri)(
    'offline upgrade retires only the main signage index before removing targets',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('index_' + crypto.randomUUID().replaceAll('-', ''));
        try {
            const loops = db.collection('signageSlideshows');
            const name = 'enabled_target_wall_unique';
            await loops.createIndex({ name: 1 }, { name }, {});
            await assert.rejects(applyUpgrade(db), /Unexpected enabled/);
            expect(await loops.indexExists(name)).toBe(true);
            await loops.dropIndex(name);
            await loops.createIndex(
                { targetWallIds: 1 },
                { name, unique: true, partialFilterExpression: { enabled: true, deletedAt: null } },
                {}
            );
            await loops.insertMany(
                ['a', 'b', 'a', 'a'].map((wall, i) => ({
                    _version: 1,
                    name: String(i),
                    updatedAt: 2,
                    enabled: i !== 2,
                    deletedAt: i === 3 ? 3 : null,
                    targetWallIds: [wall]
                }))
            );
            expect((await planUpgrade(db)).retireSignageIndex).toBe(true);
            expect(await loops.indexExists(name)).toBe(true);
            const after = await applyUpgrade(db, true, 'invite-only', {
                ...fixtureRuntime,
                acknowledgeSignage: true
            });
            expect(await loops.indexExists(name)).toBe(false);
            expect(await loops.countDocuments({ _version: 3, 'schedule.0.toMinute': 1440 })).toBe(
                4
            );
            expect(
                await applyUpgrade(db, true, 'invite-only', {
                    ...fixtureRuntime,
                    acknowledgeSignage: true
                })
            ).toEqual(after);
            const duplicate = await loops.insertOne({
                _version: 1,
                name: 'extra',
                enabled: true,
                targetWallIds: ['a']
            });
            await assert.rejects(applyUpgrade(db), /Signage overlap/);
            await loops.updateOne(
                { _id: duplicate.insertedId },
                { $set: { targetWallIds: ['c'] } }
            );
            expect(
                (
                    await applyUpgrade(db, true, 'invite-only', {
                        ...fixtureRuntime,
                        acknowledgeSignage: true
                    })
                ).schemas.signageSlideshows
            ).toBe(0);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    },
    30000
);

test.skipIf(!uri)(
    'preflight distinguishes historic slides from broken pairs, unsafe publications and conflicting pins',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('pinned_' + new ObjectId());
        try {
            const projectId = new ObjectId(),
                id = new ObjectId(),
                version = new ObjectId();
            const commits = db.collection('commits');
            const versions = db.collection('versions');
            const snapshot = { commitId: String(id), stageId: 'main' };
            await db.collection('projects').insertOne({
                _id: projectId,
                _version: 3,
                workspaceVersion: 1,
                defaultStageId: 'main',
                stages: [{ id: 'main', layout, publishedCommitId: id }]
            });
            await commits.insertOne({
                _id: id,
                _version: 3,
                projectId,
                stageId: 'main',
                createdAt: 1,
                content: { slides: [] },
                isMutableHead: true
            });
            await assert.rejects(applyUpgrade(db), /immutable saved/);
            await commits.updateOne(
                { _id: id },
                { $set: { isMutableHead: false, isAutoSave: true } }
            );
            await assert.rejects(applyUpgrade(db), /immutable saved/);
            await commits.updateOne({ _id: id }, { $set: { isAutoSave: false } });
            expect(await planUpgrade(db)).toMatchObject({
                failures: [],
                legacyPublications: [{ snapshot: String(id), source: null }]
            });
            await commits.updateOne({ _id: id }, { $set: { versionId: String(version) } });
            await assert.rejects(applyUpgrade(db), /Broken version link/);
            const pair = {
                _id: version,
                _version: 1,
                branch: '',
                projectId: String(projectId),
                snapshots: [snapshot],
                sourceCommit: null,
                build: { status: 'passed' }
            };
            await versions.insertOne({ ...pair });
            for (const invalid of [
                { projectId: String(new ObjectId()) },
                { branch: 'wrong' },
                { snapshots: [snapshot, snapshot] },
                { snapshots: [{ ...snapshot, stageId: 'other' }] },
                { snapshots: [{ ...snapshot, commitId: String(new ObjectId()) }] }
            ]) {
                await versions.updateOne({ _id: version }, { $set: invalid });
                await assert.rejects(applyUpgrade(db), /Invalid snapshot/);
                await versions.replaceOne({ _id: version }, { ...pair });
            }
            await db
                .collection<{
                    _id: string;
                    project: string;
                    stage: string;
                    source: string;
                    artifact: string;
                }>('workspaceReleases')
                .insertOne({
                    _id: String(id),
                    project: String(projectId),
                    stage: 'main',
                    source: 'a'.repeat(40),
                    artifact: 'bundle'
                });
            await assert.rejects(applyUpgrade(db), /source mismatch/);
            await versions.updateOne({ _id: version }, { $set: { sourceCommit: 'a'.repeat(40) } });
            await commits.updateOne({ _id: id }, { $set: { releaseArtifact: 'canvas' } });
            await assert.rejects(applyUpgrade(db), /artifact mismatch/);
            await commits.updateOne({ _id: id }, { $set: { releaseArtifact: 'bundle' } });
            expect(await planUpgrade(db)).toMatchObject({ failures: [], legacyPublications: [] });
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);

test.skipIf(!uri)(
    'specialized writes refuse future schemas even after a successful read',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('future_' + new ObjectId());
        try {
            const { commits, versions, signageSlideshows, walls, assets, ydocs } =
                createCollections(db);
            const id = new ObjectId(),
                key = String(id);
            const rows = db.collection('commits');
            const snapshot = {
                _id: id,
                _version: 3,
                projectId: new ObjectId(),
                stageId: 'main',
                content: { slides: [] },
                createdAt: 1
            };
            await rows.insertOne({ ...snapshot });
            await db.collection('projects').insertOne({
                _id: snapshot.projectId,
                stages: [{ id: 'main', layout, publishedCommitId: id }]
            });
            expect(await commits.findById(key)).toBeTruthy();
            for (const future of [
                { ...snapshot, _version: 4 },
                { ...snapshot, content: { slides: [], slideSchema: 3 } }
            ]) {
                await rows.replaceOne({ _id: id }, future);
                await assert.rejects(commits.sealRelease(key, null));
                await assert.rejects(
                    numberExistingReleases(db, true),
                    /Unsupported release schema/
                );
                expect(await rows.findOne({ _id: id })).toEqual(future);
            }
            const docs = {
                versions: { _id: id, _version: 3, build: { status: 'pending' } },
                signageSlideshows: { _id: id, _version: 4, enabled: true, planner: { owner: 'a' } },
                walls: { _id: id, _version: 3, wallId: 'w', bindingRevision: 1 },
                assets: { _id: id, _version: 3, url: 'test', mediaIndexOwner: 'test' },
                ydocs: { _id: id, _version: 2, scope: 'test' }
            };
            for (const [name, doc] of Object.entries(docs))
                await db.collection(name).insertOne({ ...doc });
            await assert.rejects(
                versions.setBuild(key, { status: 'passed' }),
                /unsupported schema/
            );
            await signageSlideshows.claimPlanner(key, 'a', 100);
            await signageSlideshows.releasePlanner(key, 'a');
            await walls.markPresenceUnknown('w', 1, 1);
            await assets.claimMediaIndex('other', key);
            await assets.renewMediaIndex(key, 'test');
            await ydocs.deleteByScope('test');
            for (const [name, doc] of Object.entries(docs))
                expect(await db.collection(name).findOne({ _id: id })).toEqual(doc);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);

test.skipIf(!uri)(
    'main-era extra drafts become separate experiments with unchanged history on replay',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('legacy_' + new ObjectId());
        try {
            const projectId = new ObjectId();
            const commits = db.collection('commits');
            const insert = async (
                title: string,
                mutable: boolean,
                parentId: ObjectId | null = null
            ) =>
                (
                    await commits.insertOne({
                        _version: 3,
                        projectId,
                        stageId: 'wide',
                        createdAt: Date.now(),
                        parentId,
                        content: { slides: [{ id: 'intro', name: title, order: 0, layers: [] }] },
                        isAutoSave: false,
                        isMutableHead: mutable
                    })
                ).insertedId;
            const base = await insert('old', false);
            const head = await insert('main', true, base);
            await db.collection('projects').insertOne({
                _id: projectId,
                _version: 2,
                defaultStageId: 'wide',
                stages: [{ id: 'wide', layout, headCommitId: head, publishedCommitId: base }]
            });
            const extra = await insert('other draft', true, base);
            const original = (await commits.findOne({ _id: extra }))!;
            const plan = await planUpgrade(db);
            expect(plan.failures).toEqual([]);
            expect(plan.recoverDrafts).toHaveLength(1);
            expect(await commits.findOne({ _id: extra })).toEqual(original);
            const ref = plan.recoverDrafts[0]!;
            const heads = db.collection<{ _id: string; refName: string }>('workspaceHeads');
            const id = ref.project + ':' + ref.branch;
            await heads.insertOne({ _id: id, refName: ref.name });
            await assert.rejects(applyUpgrade(db), /Cannot reserve/);
            await heads.deleteOne({ _id: id });
            const after = await applyUpgrade(db);
            expect(after.recoverDrafts).toEqual([]);
            expect(await applyUpgrade(db)).toEqual(after);
            expect(await commits.findOne({ _id: extra })).toEqual({
                ...original,
                workspaceBranch: ref.branch
            });
            expect(await heads.findOne({ _id: id })).toMatchObject({
                refName: ref.name,
                commit: '',
                dirty: false,
                legacyVisual: { version: 1, head: String(extra) }
            });
            expect(await heads.countDocuments()).toBe(1);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);

test.skipIf(!uri)(
    'restore of numbered releases without a counter cannot silently reuse release 1',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('audit_' + new ObjectId());
        try {
            const id = new ObjectId();
            const pair = await db.collection('commits').insertMany(
                ['first', 'next'].map((_, i) => ({
                    _version: 3,
                    projectId: id,
                    stageId: 'wide',
                    createdAt: i + 1,
                    content: { slides: [] },
                    isMutableHead: false,
                    isAutoSave: false
                }))
            );
            await db.collection('projects').insertOne({
                _id: id,
                _version: 2,
                defaultStageId: 'wide',
                stages: [{ id: 'wide', layout, publishedCommitId: pair.insertedIds[0] }]
            });
            await coordinateUpgrade(db, fixtureRuntime);
            await db.collection('releaseSequences').deleteMany({});
            const counters = db.collection<{ _id: string; last: number }>('releaseSequences');
            const key = String(id) + ':wide';
            const commits = createCollections(db).commits;
            const next = () => commits.publishRelease(String(pair.insertedIds[1]), async () => {});
            const failure = async () => (await planUpgrade(db)).failures.join(' ');
            expect(await failure()).toContain('missing release counter');
            expect(await applyUpgrade(db).catch((e: Error) => e.message)).toContain(
                'missing release counter'
            );
            expect(await next().catch((e: Error) => e.message)).toContain('release counter');
            expect(await counters.countDocuments()).toBe(0);
            // Even after withdrawal, without a publish audit, release numbers stay reserved.
            await db
                .collection('projects')
                .updateOne({ _id: id }, { $set: { 'stages.0.publishedCommitId': null } });
            await db
                .collection('commits')
                .updateOne({ _id: pair.insertedIds[0] }, { $set: { releaseNumber: 3 } });
            await counters.insertOne({ _id: key, last: 2 });
            expect(await failure()).toContain('behind');
            expect(await next().catch((e: Error) => e.message)).toContain('release counter');
            expect((await counters.findOne({ _id: key }))!.last).toBe(2);
            await counters.updateOne({ _id: key }, { $set: { last: 1.5 } });
            expect(await failure()).toContain('invalid release counter');
            await counters.updateOne({ _id: key }, { $set: { last: 8 } });
            // The simulated edits above also corrupted the new publication baseline.
            expect(await failure()).toContain('Invalid publication history');
            expect(await failure()).toContain('differs from the current release');
            // Recreate a legacy restore without a publication log or audit, as before.
            await db.collection('publications').deleteMany({});
            expect(await failure()).toBe('');
            expect(await next()).toBe(9);
            await db
                .collection('commits')
                .updateOne({ _id: pair.insertedIds[1] }, { $set: { releaseNumber: 3 } });
            expect(await failure()).toContain('duplicate release number');
            await db
                .collection('commits')
                .updateOne({ _id: pair.insertedIds[1] }, { $set: { releaseNumber: 0 } });
            expect(await failure()).toContain('invalid release number');
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);

test.skipIf(!uri)('admission policy is explicit, validated and preserved on replay', async () => {
    const client = await MongoClient.connect(uri!);
    const db = client.db('upgrade_' + new ObjectId());
    try {
        const config = db.collection('config'),
            key = 'auth.allowedDomains';
        const site = (hostname: string) =>
            planUpgrade(db, undefined, {
                ...fixtureRuntime,
                settings: { ...fixtureRuntime.settings, VITE_BASE_URL: 'https://' + hostname }
            });
        expect((await site('studio.imperial.ac.uk')).registration.domains).toEqual([]);
        await db.collection('user').insertOne({ email: 'example@example.test', role: 'admin' });
        expect((await site('studio.imperial.ac.uk')).registration.domains).toEqual([
            'imperial.ac.uk'
        ]);
        expect((await site('imperial.ac.uk')).registration.domains).toEqual(['imperial.ac.uk']);
        for (const host of ['imperial.ac.uk.example.test', 'notimperial.ac.uk', 'localhost'])
            expect((await site(host)).registration.domains).toEqual([]);
        await db.collection('user').deleteMany({});
        expect((await planUpgrade(db, 'imperial.ac.uk')).registration.domains).toEqual([
            'imperial.ac.uk'
        ]);
        expect(await config.countDocuments()).toBe(0);
        await applyUpgrade(db, false, 'imperial.ac.uk');
        const before = await config.findOne({ key });
        expect(before?.value).toEqual(['imperial.ac.uk']);
        await applyUpgrade(db, false, 'invite-only');
        expect(await config.findOne({ key })).toEqual(before);
        for (const value of [[], ['custom.example']]) {
            await config.updateOne({ key }, { $set: { value } });
            await applyUpgrade(db, false, 'imperial.ac.uk');
            expect((await config.findOne({ key }))?.value).toEqual(value);
        }
        for (const value of ['imperial.ac.uk', ['invalid']]) {
            await config.updateOne({ key }, { $set: { value } });
            await assert.rejects(applyUpgrade(db), /Invalid auth.allowedDomains/);
        }
        await config.insertOne({ key, value: [] });
        await assert.rejects(applyUpgrade(db), /Duplicate auth.allowedDomains/);
    } finally {
        await db.dropDatabase();
        await client.close();
    }
});

test.skipIf(!uri)(
    'offline configuration check verifies secrets and destination without initializing storage',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('upgrade_' + new ObjectId());
        try {
            const config = db.collection<{
                _id: string;
                key: string;
                secret?: ReturnType<typeof encryptValue>;
                encrypted?: boolean;
                value?: unknown;
            }>('config');
            const runtime = {
                key: 'test',
                settings: { ...fixtureRuntime.settings, target: 'test/bucket' },
                namespace: (s: Record<string, string | undefined>) => s.target
            };
            const key = 'storage.s3';
            await config.insertOne({
                _id: key,
                key,
                secret: encryptValue(runtime.settings, runtime.key),
                encrypted: true
            });
            const check = async () => planUpgrade(db, undefined, runtime);
            const first = await check();
            expect(first.failures).toEqual([]);
            expect(first.configuration.checked).toBe(1);
            expect(await config.countDocuments()).toBe(1);
            expect(JSON.stringify(first)).not.toContain('test/bucket');
            await assert.rejects(
                applyUpgrade(db, false, undefined, { ...runtime, key: undefined }),
                /original SERVER_CONFIG/
            );
            await assert.rejects(
                applyUpgrade(db, false, undefined, { ...runtime, key: 'other' }),
                /Cannot decrypt/
            );
            await config.insertOne({
                _id: 'storage.destination',
                key: 'storage.destination',
                value: destinationId('different')
            });
            expect((await check()).failures.join()).toContain('differs');
            await config.updateOne({ _id: key }, { $unset: { secret: '' } });
            expect((await check()).failures.join()).toContain('Invalid encrypted');
            expect(await db.collection('vizzyEditingHolds').countDocuments()).toBe(0);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);

test.skipIf(!uri)(
    'preflight checks ancestry, main pointers and scheduled playback before writes',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('upgrade_' + new ObjectId());
        try {
            const commits = db.collection('commits'),
                projects = db.collection('projects');
            const projectId = new ObjectId(),
                base = new ObjectId(),
                head = new ObjectId();
            const stage = { id: 'wide', layout, headCommitId: head, publishedCommitId: base };
            const row = {
                _version: 3,
                projectId,
                stageId: 'wide',
                content: { slides: [{ id: 'intro', order: 0, name: 'Intro', layers: [] }] },
                createdAt: 1
            };
            await commits.insertMany([
                { ...row, _id: base },
                { ...row, _id: head, isAutoSave: true, parentId: new ObjectId() }
            ]);
            await projects.insertOne({
                _id: projectId,
                _version: 2,
                defaultStageId: 'wide',
                stages: [stage, stage]
            });
            const errors = async () => (await planUpgrade(db)).failures.join(' ');
            expect(await errors()).toContain('Missing parent');
            expect(await errors()).toContain('duplicate format');
            expect(await errors()).toContain('Invalid main');
            await projects.updateOne({}, { $set: { stages: [stage] } });
            await commits.updateOne(
                { _id: head },
                { $set: { isAutoSave: false, workspaceBranch: 'other', parentId: base } }
            );
            expect(await errors()).toContain('Invalid main');
            await commits.updateOne({ _id: head }, { $unset: { workspaceBranch: '' } });
            await commits.updateOne({ _id: base }, { $set: { mergeParentId: head } });
            expect(await errors()).toContain('Cycle');
            await commits.updateOne({ _id: base }, { $unset: { mergeParentId: '' } });
            await db.collection('signageSlideshows').insertOne({
                _version: 1,
                layout,
                enabled: true,
                targetWallIds: ['wall'],
                entries: [{ id: 'item', projectId: String(projectId), slideId: 'absent' }]
            });
            const runtime = fixtureRuntime;
            const before = await planUpgrade(db);
            expect(before.failures).toEqual([]);
            expect(before.signage.review).toHaveLength(1);
            await assert.rejects(
                applyUpgrade(db, false, 'invite-only', runtime),
                /unplayable signage/
            );
            expect((await projects.findOne({}))?._version).toBe(2);
            await db
                .collection('walls')
                .insertOne({ _version: 2, wallId: 'wall', layoutTemplate: layout });
            await db
                .collection('signageSlideshows')
                .updateOne({}, { $set: { 'entries.0.slideId': 'intro' } });
            expect((await applyUpgrade(db, false, 'invite-only', runtime)).signage).toEqual({
                warnings: [],
                review: []
            });
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);

test.skipIf(!uri)(
    'upgrade converts legacy media flags offline and preserves existing failure details on replay',
    async () => {
        const client = await MongoClient.connect(uri!);
        const db = client.db('upgrade_' + new ObjectId());
        try {
            const assets = db.collection('assets'),
                job = new ObjectId();
            const existing = { code: 'timeout', at: 123, jobId: null };
            await db
                .collection('jobs')
                .insertOne({ _id: job, status: 'failed', error: 'unsupported codec' });
            await assets.insertMany([
                { _version: 1, url: 'old', mediaFailed: true },
                { _version: 1, url: 'current', mediaFailed: true, mediaFailure: existing },
                { _version: 1, url: 'fine', mediaFailed: false },
                {
                    _version: 1,
                    url: 'tile',
                    deepZoomJobId: String(job),
                    deepZoom: {
                        schemaVersion: 1,
                        height: 600,
                        status: 'failed',
                        error: 'old',
                        width: 9000
                    }
                }
            ]);
            expect((await planUpgrade(db)).legacyMediaFailures).toBe(4);
            expect(await assets.countDocuments({ mediaFailure: { $exists: true } })).toBe(1);
            expect((await applyUpgrade(db)).legacyMediaFailures).toBe(0);
            const before = await assets.find().sort({ _id: 1 }).toArray();
            expect(before[0]?.mediaFailure.code).toBe('unknown');
            expect(before[1]?.mediaFailure).toEqual(existing);
            expect(before[2]?.mediaFailure).toBeUndefined();
            expect(before[3]?.mediaFailure.code).toBe('unsupported');
            expect(before[3]?.deepZoom).toEqual({
                schemaVersion: 1,
                height: 600,
                status: 'queued',
                width: 9000
            });
            await applyUpgrade(db);
            expect(await assets.find().sort({ _id: 1 }).toArray()).toEqual(before);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);
