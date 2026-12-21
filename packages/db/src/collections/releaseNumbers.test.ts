import { expect, test } from 'bun:test';

import { MongoClient, ObjectId } from 'mongodb';

import { CommitsCollection } from './commits.collection';
import { coordinateUpgrade } from './installationUpgrade';
import { ProjectsCollection } from './projects.collection';
import { capturePublications, checkPublications } from './publications';
import { numberExistingReleases, planReleaseNumbers } from './releaseNumbers';
import { fixtureRuntime } from './upgradeFixture';
import { numberVersions } from './versionNumbers';

test('existing releases are numbered per format in first-publish order, after the counter', () => {
    const { plan, refused } = planReleaseNumbers(
        [
            { id: 'b', projectId: 'p', stageId: 'wide', firstPublishedAt: 30, createdAt: 1 },
            { id: 'a', projectId: 'p', stageId: 'wide', firstPublishedAt: 10, createdAt: 2 },
            // No publish record: ordered by when it was saved.
            { id: 'c', projectId: 'p', stageId: 'wide', createdAt: 20 },
            { id: 'd', projectId: 'p', stageId: 'portrait', createdAt: 5 }
        ],
        new Map([['p:portrait', 4]])
    );
    expect(plan.map((r) => [r.id, r.releaseNumber])).toEqual([
        ['a', 1],
        ['c', 2],
        ['b', 3],
        ['d', 5]
    ]);
    expect(refused).toEqual([]);
});

test('a format whose numbered release came after an unnumbered one is refused, not inverted', () => {
    const { plan, refused } = planReleaseNumbers(
        [
            // A was first published before B, but B was published again after the upgrade.
            { id: 'a', projectId: 'p', stageId: 'wide', firstPublishedAt: 10, createdAt: 1 },
            {
                id: 'b',
                projectId: 'p',
                stageId: 'wide',
                firstPublishedAt: 20,
                createdAt: 2,
                releaseNumber: 1
            },
            // Here every unnumbered release came after the numbered ones: they follow on.
            {
                id: 'c',
                projectId: 'p',
                stageId: 'tall',
                firstPublishedAt: 10,
                createdAt: 1,
                releaseNumber: 1
            },
            { id: 'd', projectId: 'p', stageId: 'tall', firstPublishedAt: 20, createdAt: 2 }
        ],
        new Map([
            ['p:wide', 1],
            ['p:tall', 1]
        ])
    );
    expect(plan).toEqual([{ id: 'd', key: 'p:tall', releaseNumber: 2 }]);
    expect(refused.map((r) => r.key)).toEqual(['p:wide']);
});

const uri = process.env.VIZZY_TEST_MONGO ?? process.env.LIBRARY_TEST_MONGO;

async function fixture(run: (db: import('mongodb').Db) => Promise<void>) {
    const client = await MongoClient.connect(uri!);
    const db = client.db('release_numbers_' + crypto.randomUUID().replaceAll('-', ''));
    try {
        await coordinateUpgrade(db, fixtureRuntime);
        await run(db);
    } finally {
        await db.dropDatabase();
        await client.close();
    }
}

/** Publish with a stage write that succeeds; the number comes in the same transaction. */
const publish = (commits: CommitsCollection, id: ObjectId) =>
    commits.publishRelease(id.toHexString(), async () => {});

const refusal = (work: Promise<unknown>) =>
    work.then(
        () => 'accepted',
        (e: Error) => e.message
    );

const saved = (projectId: ObjectId, stageId: string, extra: object = {}) => ({
    _id: new ObjectId(),
    projectId,
    stageId,
    parentId: null,
    message: 'v',
    content: { slides: [] },
    isAutoSave: false,
    isMutableHead: false,
    createdAt: Date.now(),
    _version: 3,
    ...extra
});

test.skipIf(!uri)(
    'concurrent publishes get distinct numbers, one sequence per format, never reused',
    async () =>
        fixture(async (db) => {
            const commits = new CommitsCollection(db);
            const project = new ObjectId();
            const wide = Array.from({ length: 12 }, () => saved(project, 'wide'));
            const portrait = [saved(project, 'portrait'), saved(project, 'portrait')];
            await db.collection('commits').insertMany([...wide, ...portrait]);
            const numbers = await Promise.all(wide.map((c) => publish(commits, c._id)));
            expect([...numbers].sort((a, b) => a - b)).toEqual(
                Array.from({ length: 12 }, (_, i) => i + 1)
            );
            // Publishing the same version again keeps its number.
            expect(await publish(commits, wide[3]._id)).toBe(numbers[3]);
            // Concurrent publishes of one version agree on a single number.
            const same = await Promise.all(
                Array.from({ length: 5 }, () => publish(commits, portrait[0]._id))
            );
            expect(new Set(same).size).toBe(1);
            const next = await publish(commits, portrait[1]._id);
            expect(next).toBeGreaterThan(same[0]);
        }),
    30_000
);

test.skipIf(!uri)(
    'a refused publish takes no number, and the next publish does not skip one',
    async () =>
        fixture(async (db) => {
            const commits = new CommitsCollection(db);
            const project = new ObjectId();
            const raced = saved(project, 'wide');
            const next = saved(project, 'wide');
            await db.collection('commits').insertMany([raced, next]);
            // The conditional stage write fails, as when another publish changed the stage first.
            const changed = 'The published revision changed. Reload before publishing.';
            expect(
                await refusal(
                    commits.publishRelease(raced._id.toHexString(), async () => {
                        throw Error(changed);
                    })
                )
            ).toBe(changed);
            const number = async (c: { _id: ObjectId }) =>
                (await db.collection('commits').findOne({ _id: c._id }))?.releaseNumber;
            expect(await number(raced)).toBeUndefined();
            expect(await db.collection('releaseSequences').countDocuments()).toBe(0);
            expect(await publish(commits, next._id)).toBe(1);
            expect(await number(raced)).toBeUndefined();
        }),
    30_000
);

test.skipIf(!uri)(
    'a working copy or autosave is refused a release number',
    async () =>
        fixture(async (db) => {
            const commits = new CommitsCollection(db);
            const project = new ObjectId();
            const head = saved(project, 'wide', { isMutableHead: true });
            const auto = saved(project, 'wide', { isAutoSave: true });
            await db.collection('commits').insertMany([head, auto]);
            expect(await refusal(publish(commits, head._id))).toContain(
                'Only saved versions are published'
            );
            expect(await refusal(publish(commits, auto._id))).toContain(
                'Only saved versions are published'
            );
            expect(await db.collection('releaseSequences').countDocuments()).toBe(0);
        }),
    30_000
);

test.skipIf(!uri)(
    'the backfill numbers published versions in publish order',
    async () =>
        fixture(async (db) => {
            const project = new ObjectId();
            const first = saved(project, 'wide', { createdAt: 3 });
            const second = saved(project, 'wide', { createdAt: 1 });
            const current = saved(project, 'wide', { createdAt: 2 });
            const never = saved(project, 'wide', { createdAt: 0 });
            // Sealed by a publish attempt that was then refused: never published, not a release.
            const sealed = saved(project, 'wide', { createdAt: 4, releaseArtifact: 'canvas' });
            await db.collection('commits').insertMany([first, second, current, never, sealed]);
            await db.collection('projects').insertOne({
                _id: project,
                stages: [{ id: 'wide', publishedCommitId: current._id }]
            });
            await db.collection('audits').insertMany([
                {
                    action: 'STAGE_PUBLISHED',
                    createdAt: 100,
                    changes: { stageId: 'wide', publishedCommitId: first._id.toHexString() }
                },
                {
                    action: 'STAGE_PUBLISHED',
                    createdAt: 200,
                    changes: { stageId: 'wide', publishedCommitId: second._id.toHexString() }
                },
                {
                    action: 'STAGE_PUBLISHED',
                    createdAt: 300,
                    changes: { stageId: 'wide', publishedCommitId: current._id.toHexString() }
                },
                {
                    action: 'STAGE_PUBLISHED',
                    createdAt: 400,
                    changes: { stageId: 'wide', publishedCommitId: first._id.toHexString() }
                }
            ]);
            const dry = await numberExistingReleases(db, false);
            expect(dry.plan.length).toBe(3);
            expect(
                await db.collection('commits').countDocuments({ releaseNumber: { $exists: true } })
            ).toBe(0);
            // Two backfills racing number each release once and leave no gap.
            const runs = await Promise.all([
                numberExistingReleases(db, true),
                numberExistingReleases(db, true)
            ]);
            expect(runs.flatMap((r) => r.plan).length).toBe(3);
            const number = async (c: { _id: ObjectId }) =>
                (await db.collection('commits').findOne({ _id: c._id }))?.releaseNumber;
            expect([await number(first), await number(second), await number(current)]).toEqual([
                1, 2, 3
            ]);
            expect(await number(never)).toBeUndefined();
            expect(await number(sealed)).toBeUndefined();
            expect((await db.collection('releaseSequences').findOne({}))?.last).toBe(3);
            // Repeating it changes nothing, and the next publish continues the sequence.
            expect(await numberExistingReleases(db, true)).toEqual({ plan: [], refused: [] });
            expect(await publish(new CommitsCollection(db), never._id)).toBe(4);
        }),
    30_000
);

test.skipIf(!uri)(
    'per-format history records rollback, restore and withdrawal without renumbering or duplicating a race (VER-38)',
    async () =>
        fixture(async (db) => {
            const commits = new CommitsCollection(db),
                projects = new ProjectsCollection(db);
            const id = new ObjectId(),
                project = String(id);
            const a = saved(id, 'wide'),
                b = saved(id, 'wide'),
                other = saved(id, 'tall');
            await db.collection('commits').insertMany([a, b, other]);
            await db.collection('projects').insertOne({
                _id: id,
                _version: 3,
                workspaceVersion: 1,
                defaultStageId: 'wide',
                stages: [{ id: 'wide' }, { id: 'tall' }]
            });
            const move = (before: string | null, to: typeof a | null, format = 'wide') => {
                const change = { project, format, before, by: 'editor@example.test' };
                const apply = (session: import('mongodb').ClientSession) =>
                    projects.setStagePublishedCommit(
                        project,
                        format,
                        to ? String(to._id) : null,
                        before,
                        format === 'wide',
                        session
                    );
                return to
                    ? commits.publishRelease(String(to._id), apply, change)
                    : commits.withdrawRelease(change, apply);
            };
            const one = String(a._id),
                two = String(b._id);
            expect(await move(null, a)).toBe(1);
            expect(await move(null, other, 'tall')).toBe(1);
            expect(await move(one, b)).toBe(2);
            const result = await Promise.allSettled([move(two, a), move(two, a)]);
            expect(result.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
            expect(await move(one, b)).toBe(2);
            await move(two, null);
            expect(await move(null, b)).toBe(2);
            expect(
                (await commits.publicationHistory(project, 'wide'))
                    .reverse()
                    .map((p) => [p.sequence, p.kind, p.releaseNumber])
            ).toEqual([
                [1, 'publish', 1],
                [2, 'publish', 2],
                [3, 'rollback', 1],
                [4, 'restore', 2],
                [5, 'unpublish', null],
                [6, 'restore', 2]
            ]);
            expect(await commits.publicationHistory(project, 'tall')).toHaveLength(1);
            expect(await commits.publicationHistory(project, 'wide', 3)).toHaveLength(2);
            await capturePublications(db);
            expect(await commits.publicationHistory(project, 'wide')).toHaveLength(6);
        }),
    30000
);

test.skipIf(!uri)(
    'capture only proven legacy pointers and leave their unknown date and actor blank',
    async () =>
        fixture(async (db) => {
            const id = new ObjectId(),
                project = String(id);
            const old = saved(id, 'wide', { releaseNumber: 7 });
            await db.collection('commits').insertOne(old);
            await db.collection('projects').insertOne({
                _id: id,
                stages: [
                    { id: 'tall', publishedCommitId: null },
                    { id: 'wide', publishedCommitId: old._id }
                ]
            });
            await capturePublications(db);
            await capturePublications(db);
            expect(await checkPublications(db)).toEqual([]);
            await db
                .collection('projects')
                .updateOne({ _id: id }, { $set: { 'stages.1.publishedCommitId': null } });
            expect((await checkPublications(db)).join(' ')).toContain(
                'differs from the current release'
            );
            await db.collection('publications').updateOne({}, { $set: { _version: 2 } });
            expect((await checkPublications(db)).join(' ')).toContain(
                'Invalid publication history'
            );
            const rows = await new CommitsCollection(db).publicationHistory(project, 'wide');
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
                kind: 'baseline',
                releaseNumber: 7,
                releaseId: String(old._id),
                at: null,
                by: null
            });
        })
);

test.skipIf(!uri)(
    'rejects circular version ancestry and never reallocates a lost permanent number',
    async () =>
        fixture(async (db) => {
            const projectId = String(new ObjectId()),
                a = new ObjectId(),
                b = new ObjectId();
            const common = {
                projectId,
                _version: 2,
                configuration: null,
                snapshots: [{ stageId: 'wide', commitId: String(new ObjectId()) }]
            };
            await db.collection('versions').insertMany([
                { ...common, _id: a, number: 1, parents: [String(b)] },
                { ...common, _id: b, number: 2, parents: [String(a)] }
            ]);
            await db
                .collection<{ _id: string; last: number }>('versionSequences')
                .insertOne({ _id: projectId, last: 2 });
            expect((await numberVersions(db)).failures.join(' ')).toContain(
                'Circular version ancestry'
            );
            await db
                .collection('versions')
                .updateOne({ _id: a }, { $set: { parents: [] }, $unset: { number: 1 } });
            expect((await numberVersions(db, true)).failures.join(' ')).toContain(
                'Missing permanent version number'
            );
            expect((await db.collection('versions').findOne({ _id: a }))?.number).toBeUndefined();
        })
);

test.skipIf(!uri)(
    'only pristine automatic experiments idle for 30 days archive, once across gateways (VER-16, VER-58)',
    async () =>
        fixture(async (db) => {
            const projectId = new ObjectId(),
                project = String(projectId),
                now = Date.now(),
                old = now - 31 * 86400000;
            const refs = db.collection<{
                _id: string;
                version: number;
                gitHidden?: boolean;
                dirty: boolean;
                origin: { via: string; automatic: boolean; at: number };
                lastVisit?: number;
                commit: string;
            }>('workspaceHeads');
            const content = { slides: [{ name: 'Original' }] };
            const parentId = (
                await db
                    .collection('commits')
                    .insertOne({ projectId, stageId: 'main', isMutableHead: false, content })
            ).insertedId;
            const names = [
                'idle',
                'manual',
                'new',
                'changed',
                'visit',
                'code',
                'slides',
                'settings',
                'review',
                'bound',
                'saved',
                'autosave',
                'preview'
            ];
            const branchOf = (name: string) => String(names.indexOf(name)).padStart(32, '0');
            for (const name of names) {
                const branch = branchOf(name),
                    _id = project + ':' + branch;
                await refs.insertOne({
                    _id,
                    version: name === 'changed' ? 2 : 1,
                    dirty: name === 'code',
                    origin: {
                        via: 'studio',
                        automatic: name !== 'manual',
                        at: name === 'new' ? now : old
                    },
                    commit: '',
                    ...(name === 'visit' ? { lastVisit: now } : {})
                });
                const copy = await db.collection('commits').insertOne({
                    projectId,
                    stageId: 'main',
                    workspaceBranch: branch,
                    parentId,
                    isMutableHead: true,
                    content: name === 'slides' ? { slides: [] } : content
                });
                if (name === 'settings')
                    await db
                        .collection('config')
                        .insertOne({ scope: 'workspace', projectId: _id, version: 2 });
                if (name === 'review')
                    await db
                        .collection('workspaceMergeReviews')
                        .insertOne({ project, branch, state: 'open' });
                if (name === 'bound')
                    await db.collection('walls').insertOne({
                        boundProjectId: project,
                        boundCommitId: String(copy.insertedId)
                    });
                if (name === 'saved')
                    await db.collection('versions').insertOne({ projectId: project, branch });
                if (name === 'autosave')
                    await db
                        .collection('commits')
                        .insertOne({ projectId, workspaceBranch: branch, isAutoSave: true });
                if (name === 'preview')
                    await db
                        .collection<{ _id: string; expires: Date }>('workspacePreviewSessions')
                        .insertOne({ _id, expires: new Date(now + 10000) });
            }
            const { VersionsCollection } = await import('./versions.collection');
            const events: string[] = [];
            const sweep = () =>
                new VersionsCollection(db).archiveIdleExperiments(now, (p, b) =>
                    events.push(p + ':' + b)
                );
            await Promise.all([sweep(), sweep()]);
            await sweep();
            expect(events).toEqual([project + ':' + branchOf('idle')]);
            expect(await refs.countDocuments({ gitHidden: true })).toBe(1);
            expect(
                await db.collection('workspaceActivity').countDocuments({ idleArchive: true })
            ).toBe(1);
            expect(await db.collection('commits').countDocuments({ isMutableHead: true })).toBe(
                names.length
            );
        }),
    30000
);
