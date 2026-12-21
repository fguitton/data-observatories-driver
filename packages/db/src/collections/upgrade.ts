import { isDeepStrictEqual } from 'node:util';

import { inspectMedia, recordMediaFailures } from './upgradeMedia';
export { recordMediaFailures };
import { type Db, type Document, ObjectId } from 'mongodb';

import { StageLayout, stageLayoutsEqual } from '../schema';
import { ALLOWED_DOMAINS_KEY, parseAllowedDomains } from '../signIn';
import { schemaRange } from './_base';
import { historyPlan, pairHistoricalSnapshots } from './historicalVersions';
import { createCollections, numberExistingReleases, moveStoredBackgrounds } from './index';
import { inspectCoordinator } from './installationState';
import { adoptLegacyJob, inspectLegacyJobs } from './legacyJobs';
import { freezePublication } from './legacyPublication';
import { capturePublications, checkPublications } from './publications';
import { RolesCollection } from './roles.collection';
import { commitStage, migrateProjectV1ToV2 } from './stageMigrations';
import { inspectConfiguration, type UpgradeRuntime } from './upgradeConfig';
import { inspectHistory, inspectSignage, inspectSlides } from './upgradeReferences';
import { numberVersions } from './versionNumbers';
import { matchesSnapshot } from './versions.collection';

/** Inspect both sides of every saved pair, without loading slide payloads or guessing a Git ref. */
export async function checkVersions(
    db: Db,
    published: Set<string>,
    failures: string[],
    runtime?: UpgradeRuntime
) {
    const sources = new Map<string, Set<string>>();
    function track(project: string, source: string) {
        if (!sources.has(project)) sources.set(project, new Set());
        sources.get(project)!.add(source);
    }
    const pins = new Map<string, Document>();
    for await (const pin of db.collection<Document & { _id: string }>('workspaceReleases').find(
        {},
        {
            projection: { project: 1, stage: 1, source: 1, artifact: 1, pack: 1, configVersion: 1 }
        }
    ))
        pins.set(pin._id, pin);
    const snapshots = new Map<string, Document>();
    for await (const row of db.collection('commits').find(
        {
            $or: [
                { versionId: { $exists: true } },
                { releaseArtifact: { $exists: true } },
                {
                    _id: {
                        $in: [...published, ...pins.keys()]
                            .filter((id) => ObjectId.isValid(id))
                            .map((id) => new ObjectId(id))
                    }
                }
            ]
        },
        {
            projection: {
                projectId: 1,
                stageId: 1,
                workspaceBranch: 1,
                isMutableHead: 1,
                isAutoSave: 1,
                versionId: 1,
                sourceNotRecorded: 1,
                releaseArtifact: 1
            }
        }
    ))
        snapshots.set(String(row._id), row);

    const legacyPublications: { snapshot: string; source: string | null }[] = [];
    for (const [id, pin] of pins) {
        const row = snapshots.get(id);
        if (
            !row ||
            row.isMutableHead ||
            row.isAutoSave ||
            String(row.projectId) !== pin.project ||
            commitStage(row) !== pin.stage ||
            !pin.artifact ||
            !pin.source
        )
            failures.push('Invalid release pin on ' + id);
        else track(pin.project, pin.source);
    }
    const paired = new Set<string>();
    for await (const row of db.collection('versions').find({})) {
        const id = String(row._id);
        if (
            !Array.isArray(row.snapshots) ||
            (!row.snapshots.length && !row.sourceCommit) ||
            row.snapshots.some((link: Document) => !link?.stageId || !link.commitId) ||
            typeof row.branch !== 'string' ||
            (row.sourceCommit !== null && !/^[a-f0-9]{40}$/.test(row.sourceCommit))
        ) {
            failures.push('Invalid saved version ' + id);
            continue;
        }
        if (
            typeof row.projectId !== 'string' ||
            !/^[a-f0-9]{24}$/.test(row.projectId) ||
            !(await db
                .collection('projects')
                .findOne({ _id: new ObjectId(row.projectId) }, { projection: { _id: 1 } }))
        )
            failures.push('Unknown project on saved version ' + id);
        else if (row.sourceCommit) track(row.projectId, row.sourceCommit);
        const version = {
            id,
            projectId: row.projectId,
            branch: row.branch,
            snapshots: row.snapshots
        };
        for (const { commitId } of version.snapshots) {
            const snapshot = snapshots.get(commitId);
            if (
                !snapshot ||
                !matchesSnapshot(version, {
                    id: commitId,
                    projectId: String(snapshot.projectId),
                    versionId: snapshot.versionId,
                    workspaceBranch: snapshot.workspaceBranch,
                    stageId: commitStage(snapshot),
                    isMutableHead: snapshot.isMutableHead,
                    isAutoSave: snapshot.isAutoSave
                })
            ) {
                failures.push('Invalid snapshot ' + commitId + ' in version ' + id);
                continue;
            }
            if (
                row.kind === 'migrated' &&
                (row.sourceNotRecorded !== (row.sourceCommit === null) ||
                    snapshot.sourceNotRecorded !== row.sourceNotRecorded ||
                    row.configuration !== null ||
                    (row.sourceCommit && !pins.has(commitId)))
            )
                failures.push('Invalid historical provenance on ' + commitId);
            paired.add(commitId);
            const pin = pins.get(commitId);
            if (
                (pin && pin.source !== row.sourceCommit) ||
                ((published.has(commitId) || snapshot.releaseArtifact) && row.sourceCommit && !pin)
            )
                failures.push('Release source mismatch on ' + commitId);
            if ((published.has(commitId) || pin) && row.build?.status !== 'passed')
                failures.push('Unvalidated release on ' + commitId);
        }
    }
    for (const [id, row] of snapshots) {
        const pin = pins.get(id);
        if (
            row.releaseArtifact !== undefined &&
            row.releaseArtifact !== (pin?.artifact ?? 'canvas')
        )
            failures.push('Release artifact mismatch on ' + id);
        if (row.versionId != null && !paired.has(id)) failures.push('Broken version link on ' + id);
        if (row.versionId == null && published.has(id))
            legacyPublications.push({ snapshot: id, source: pin?.source ?? null });
    }
    // Unpublished projects and dirty branches may have no saved version or release pin.
    // The namespace revision document is not a branch.
    if (runtime?.verifyWorkspace) {
        for await (const head of db
            .collection<{ _id: string }>('workspaceHeads')
            .find({}, { projection: { _id: 1 } })) {
            if (typeof head._id === 'string' && /^[a-f0-9]{24}#refs$/.test(head._id)) continue;
            if (typeof head._id !== 'string' || !/^[a-f0-9]{24}(:[a-f0-9]{32})?$/.test(head._id)) {
                failures.push('Invalid workspace branch identifier');
                continue;
            }
            const project = head._id.slice(0, 24);
            if (!sources.has(project)) sources.set(project, new Set());
        }
    }
    for (const [project, ids] of sources) {
        if (!runtime) continue;
        if (
            !(await db
                .collection('projects')
                .findOne({ _id: new ObjectId(project) }, { projection: { _id: 1 } }))
        )
            failures.push('Unknown workspace project ' + project);
        if (!runtime.verifyWorkspace) {
            failures.push('Verify workspace objects for ' + project);
            continue;
        }
        try {
            await runtime.verifyWorkspace(
                db,
                project,
                [...ids],
                [...pins.values()]
                    .filter((p) => p.project === project)
                    .map((p) => ({
                        source: p.source,
                        artifact: p.artifact,
                        pack: p.pack,
                        configVersion: p.configVersion
                    }))
            );
        } catch {
            failures.push('Missing or invalid workspace source or release bundle for ' + project);
        }
    }
    return legacyPublications.sort((a, b) => a.snapshot.localeCompare(b.snapshot));
}

type LegacyDraft = { project: string; stage: string; head: string; branch: string; name: string };

/** Main allowed several mutable heads without an experiment key, including a demoted main. */
async function legacyDrafts(db: Db, failures: string[]) {
    const planned: LegacyDraft[] = [];
    const heads = db.collection<Document & { _id: string }>('workspaceHeads');
    const counts = new Map<string, number>();
    for await (const row of db
        .collection('commits')
        .find(
            { isMutableHead: true, workspaceBranch: null },
            { projection: { projectId: 1, stageId: 1, isAutoSave: 1, versionId: 1 } }
        )) {
        const head = String(row._id),
            project = String(row.projectId),
            stage = commitStage(row);
        const raw = ObjectId.isValid(project)
            ? await db.collection('projects').findOne({ _id: new ObjectId(project) })
            : null;
        const owner = raw && ((raw._version ?? 0) < 2 ? migrateProjectV1ToV2(raw) : raw);
        const format = owner?.stages?.find((item: Document) => item.id === stage);
        if (String(format?.headCommitId) === head) continue;
        if (!format?.headCommitId || row.isAutoSave || row.versionId) {
            failures.push('Review unassigned working copy ' + head + ' in ' + project);
            continue;
        }
        const branch = '00000000' + head,
            name = 'legacy-' + head;
        const count =
            counts.get(project) ??
            (await heads.countDocuments({
                _id: { $regex: '^' + project + ':' },
                refName: { $exists: true }
            }));
        counts.set(project, count + 1);
        if (
            count >= 128 ||
            (await heads.findOne({
                $or: [
                    { _id: project + ':' + branch },
                    {
                        _id: { $regex: '^' + project + ':' },
                        refName: { $regex: '^' + name + '(/|$)', $options: 'i' }
                    }
                ]
            }))
        ) {
            failures.push('Cannot reserve experiment ' + name + ' in ' + project);
            continue;
        }
        planned.push({ project, stage, head, branch, name });
    }
    return planned;
}

async function recoverDraft(db: Db, draft: LegacyDraft) {
    const { project, stage, head, branch, name } = draft;
    await db.client.withSession((session) =>
        session.withTransaction(
            async () => {
                const result = await db.collection('commits').updateOne(
                    {
                        _id: new ObjectId(head),
                        _version: 3,
                        projectId: new ObjectId(project),
                        stageId: stage,
                        isMutableHead: true,
                        workspaceBranch: null
                    },
                    { $set: { workspaceBranch: branch } },
                    { session }
                );
                if (!result.matchedCount)
                    throw Error('Working copy changed during upgrade ' + head);
                await db.collection<Document & { _id: string }>('workspaceHeads').insertOne(
                    {
                        _id: project + ':' + branch,
                        refName: name,
                        version: 1,
                        files: [],
                        commit: '',
                        pack: '',
                        dirty: false,
                        legacyVisual: { version: 1, head }
                    },
                    { session }
                );
            },
            { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }
        )
    );
}

async function checkReferences(db: Db, runtime?: UpgradeRuntime) {
    const published = new Set<string>();
    const freeze = new Set<string>();
    const failures: string[] = [];
    const commits = db.collection('commits');
    async function reference(
        project: unknown,
        id: unknown,
        stage?: string,
        slide?: string,
        publication = false,
        wall?: Document
    ) {
        const key = String(id);
        const found =
            ObjectId.isValid(key) &&
            (await commits.findOne(
                { _id: new ObjectId(key) },
                {
                    projection: {
                        projectId: 1,
                        stageId: 1,
                        isMutableHead: 1,
                        workspaceBranch: 1,
                        versionId: 1,
                        releaseArtifact: 1,
                        releaseNumber: 1,
                        isAutoSave: 1,
                        'content.slides.id': 1
                    }
                }
            ));
        if (
            !found ||
            String(found.projectId) !== String(project) ||
            (stage && commitStage(found) !== stage) ||
            (slide && !found.content?.slides?.some((s: Document) => s.id === slide))
        )
            failures.push('Unresolved reference ' + key + ' in ' + String(project));
        else {
            if (wall) {
                const owner = await db
                    .collection('projects')
                    .findOne({ _id: new ObjectId(String(project)) });
                const projected =
                    owner && ((owner._version ?? 0) < 2 ? migrateProjectV1ToV2(owner) : owner);
                const format = projected?.stages?.find(
                    (s: Document) => s.id === commitStage(found)
                );
                const target = wall.layoutTemplate && StageLayout.safeParse(wall.layoutTemplate);
                if (
                    !format?.layout ||
                    format.archivedAt ||
                    (target && (!target.success || !stageLayoutsEqual(format.layout, target.data)))
                )
                    failures.push(
                        'Invalid bound format or layout on ' + wall.wallId + ' for ' + key
                    );
            }
            if (publication) {
                if (
                    found.isMutableHead === true &&
                    !found.isAutoSave &&
                    found.versionId == null &&
                    found.workspaceBranch == null &&
                    found.releaseNumber === undefined &&
                    found.releaseArtifact === undefined &&
                    found.content?.slides?.length &&
                    found.projectId instanceof ObjectId
                )
                    freeze.add(key);
                else if (found.isMutableHead || found.isAutoSave)
                    failures.push('Publication must be an immutable saved snapshot ' + key);
                else published.add(key);
            } else if (stage && (found.isAutoSave || found.workspaceBranch))
                failures.push('Invalid main working copy ' + key);
        }
    }
    for await (const row of db.collection('projects').find({})) {
        if (row.customPort != null) failures.push('Replace customPort on ' + String(row._id));
        const project = (row._version ?? 0) < 2 ? migrateProjectV1ToV2(row) : row;
        if (
            !project.stages?.some(
                (stage: Document) => !stage.archivedAt && stage.id === project.defaultStageId
            )
        )
            failures.push('Invalid default stage on ' + String(row._id));
        const ids = new Set<string>();
        for (const stage of project.stages ?? []) {
            if (typeof stage.id !== 'string' || !stage.id || ids.has(stage.id))
                failures.push('Missing or duplicate format ID on ' + String(row._id));
            ids.add(stage.id);
            if (!StageLayout.safeParse(stage.layout).success)
                failures.push('Invalid layout for format ' + stage.id + ' in ' + String(row._id));
            if (stage.headCommitId) await reference(row._id, stage.headCommitId, stage.id);
            if (stage.publishedCommitId)
                await reference(row._id, stage.publishedCommitId, stage.id, undefined, true);
        }
    }
    let bindings = 0,
        clearLive = 0;
    for await (const wall of db.collection('walls').find({})) {
        if (!wall.boundProjectId && !wall.boundCommitId && !wall.boundSlideId) continue;
        if (
            !wall.boundProjectId ||
            (wall.bindingRevision !== undefined &&
                (!Number.isSafeInteger(wall.bindingRevision) || wall.bindingRevision < 1))
        ) {
            failures.push('Invalid binding on ' + wall.wallId);
            continue;
        }
        if (wall.bindingRevision === undefined) {
            bindings++;
            if (wall.boundSource === 'live') {
                clearLive++;
                continue;
            }
        }
        if (
            !wall.boundCommitId ||
            !wall.boundSlideId ||
            !['live', 'signage', 'gallery'].includes(wall.boundSource)
        )
            failures.push('Incomplete binding on ' + wall.wallId);
        else
            await reference(
                wall.boundProjectId,
                wall.boundCommitId,
                undefined,
                wall.boundSlideId,
                wall.boundSource !== 'live',
                wall
            );
    }
    return {
        failures,
        bindings,
        clearLive,
        freezePublications: [...freeze].sort(),
        legacyPublications: await checkVersions(db, published, failures, runtime)
    };
}

export async function registrationPlan(
    db: Db,
    failures: string[],
    selection?: string,
    baseURL?: string
) {
    const rows = await db
        .collection('config')
        .find({ key: ALLOWED_DOMAINS_KEY }, { projection: { value: 1, encrypted: 1 } })
        .limit(2)
        .toArray();
    if (rows.length > 1) failures.push('Duplicate auth.allowedDomains records');
    const stored = rows[0];
    if (stored) {
        try {
            if (
                stored.encrypted ||
                !Array.isArray(stored.value) ||
                stored.value.some(
                    (entry: unknown) =>
                        typeof entry !== 'string' || parseAllowedDomains(entry)[0] !== entry
                )
            )
                throw Error();
        } catch {
            failures.push('Invalid auth.allowedDomains. Expected an array of lowercase domains.');
            return { action: 'invalid', domains: [] };
        }
        return { action: 'preserve', domains: stored.value as string[] };
    }
    // Never take the installation identity from a request host, email or proxy header.
    if (selection === undefined) {
        const host = baseURL && URL.canParse(baseURL) ? new URL(baseURL).hostname : '';
        const imperial = host === 'imperial.ac.uk' || host.endsWith('.imperial.ac.uk');
        const existing =
            imperial && (await db.collection('user').findOne({}, { projection: { _id: 1 } }));
        selection = existing ? 'imperial.ac.uk' : 'invite-only';
    }
    const domains = selection === 'invite-only' ? [] : parseAllowedDomains(selection);
    if (!domains.length && selection !== 'invite-only')
        throw Error('Specify a domain or invite-only');
    return { action: 'initialize', domains };
}

/** Shared checks for a full preflight and a restart after restore. Never repair a live system. */
export async function installationIntegrity(db: Db, runtime?: UpgradeRuntime, current = false) {
    const references = await checkReferences(db, runtime);
    const { failures, freezePublications } = references;
    if (current) {
        for (const repo of Object.values(createCollections(db))) {
            const bad = await db.collection(repo.collectionName).findOne(
                {
                    $nor: [
                        {
                            _version: { $exists: true },
                            ...schemaRange('_version', repo.currentVersion, repo.currentVersion)
                        }
                    ]
                },
                { projection: { _id: 1 } }
            );
            if (bad)
                failures.push(
                    'Unsupported schema in ' + repo.collectionName + ' on ' + String(bad._id)
                );
        }
        await inspectHistory(db, failures);
        await inspectSlides(db, failures);
        if (await inspectMedia(db, failures)) failures.push('Unconverted legacy media failures');
        if (!failures.length) await runtime?.checkLocalTiles?.(db);
        // Saved versions retain their source bytes and use the compatibility view.
        // A restored working copy needs the same conversion and review as first startup.
        if (!failures.length) {
            for (const row of await moveStoredBackgrounds(db, false)) {
                if (row.action !== 'kept')
                    failures.push(
                        'Restored background requires ' +
                            (row.action === 'review' ? 'review' : 'conversion') +
                            ' on ' +
                            row.id
                    );
            }
        }
        if (freezePublications.length || references.bindings)
            failures.push('Legacy publications or bindings require offline upgrade');
    }
    for (const [name, field, max] of [
        ['commits', 'content.slideSchema', 2],
        ['projects', 'workspaceVersion', 1],
        ['user', 'permissionsVersion', 1]
    ] as const) {
        // Historic snapshots preserve their original content, including absent slideSchema.
        const required = current && name !== 'commits';
        const valid = {
            ...schemaRange(field, max, 1),
            ...(required ? { [field]: { $exists: true } } : {})
        };
        const bad = await db
            .collection(name)
            .findOne({ $nor: [valid] }, { projection: { _id: 1 } });
        if (bad)
            failures.push(
                (field === 'content.slideSchema'
                    ? 'Unknown or inconsistent slide schema'
                    : field === 'permissionsVersion'
                      ? 'Unsupported permissions version'
                      : 'Unsupported ' + field) +
                    ' on ' +
                    String(bad._id)
            );
    }
    const inconsistent = await db
        .collection('commits')
        .findOne(
            { 'content.slideSchema': 2, 'content.slides.layers.type': 'background' },
            { projection: { _id: 1 } }
        );
    if (inconsistent)
        failures.push('Unknown or inconsistent slide schema on ' + String(inconsistent._id));
    const review = await db
        .collection('projects')
        .findOne(
            { formatReview: { $exists: true }, 'formatReview.schema': { $ne: 1 } },
            { projection: { _id: 1 } }
        );
    if (review) failures.push('Unsupported format review on ' + String(review._id));
    const versions = await numberVersions(db);
    failures.push(...versions.failures, ...(await checkPublications(db)));
    if (current && versions.pending)
        failures.push('Unnumbered project versions require installation upgrade');
    const releases = await numberExistingReleases(db, false, freezePublications);
    for (const refusal of releases.refused) failures.push(refusal.key + ' ' + refusal.reason);
    if (current && releases.plan.length)
        failures.push('Unnumbered releases require offline upgrade');
    return { ...references, releases, unnumberedVersions: versions.pending };
}

/** Main to Studio, offline only. The plan is derived from durable data on every retry. */
export async function planUpgrade(
    db: Db,
    registrationChoice?: string,
    runtime?: UpgradeRuntime,
    ownHold?: string
) {
    const installation = await inspectCoordinator(db, undefined, ownHold);
    const repos = createCollections(db);
    const schemas: Record<string, number> = {};
    for (const repo of Object.values(repos))
        schemas[repo.collectionName] = await repo.upgradeSchema();
    const {
        failures,
        bindings,
        clearLive,
        legacyPublications,
        freezePublications,
        releases,
        unnumberedVersions
    } = await installationIntegrity(db, runtime);
    if (installation.failure) failures.push(installation.failure);
    if (
        installation.version > 0 &&
        !(await db
            .collection('config')
            .findOne({ key: 'storage.destination' }, { projection: { _id: 1 } }))
    )
        failures.push(
            'Missing storage destination on an upgraded installation. Restore the original configuration.'
        );
    const auditExpiry = await repos.audits.expiryPlan();
    failures.push(...auditExpiry.failures);
    const signage = await repos.signageSlideshows.checkUpgrade();
    failures.push(...signage.failures);
    if (
        await db
            .collection('vizzyClusterMembers')
            .findOne({ $expr: { $gt: ['$expires', '$$NOW'] } })
    )
        failures.push('Stop gateways and wait for membership expiry');
    await inspectSlides(db, failures);
    const backgrounds = await moveStoredBackgrounds(db, false, true, freezePublications);
    for (const row of backgrounds)
        if (row.action === 'review') {
            for (const issue of row.review)
                failures.push(
                    'Review background on ' +
                        row.id +
                        ' slide ' +
                        issue.slide +
                        ': ' +
                        issue.reasons.join(', ')
                );
        }
    const accounts = await db.collection('user').countDocuments({
        $or: [{ permissionsVersion: { $exists: false } }, { role: { $in: ['viewer', 'editor'] } }]
    });
    // Local identifiers let an operator find affected accounts without printing email addresses.
    const accessReview = [];
    for await (const user of db
        .collection('user')
        .find(
            {},
            { projection: { role: 1, roleIds: 1, canManageSignage: 1, trustedPublisher: 1 } }
        )) {
        const staff = ['admin', 'operator'].includes(user.role);
        const reasons = [];
        if (!staff && user.canManageSignage === true && user.trustedPublisher !== true)
            reasons.push('legacy publishing grant lost');
        if (
            !staff &&
            !user.canManageSignage &&
            [undefined, null, '', 'viewer', 'editor', 'user'].includes(user.role)
        )
            reasons.push('can now edit own and collaborated loops');
        if (user.role === 'operator') reasons.push('wall draft override removed');
        if (
            user.roleIds?.some(
                (id: string) => !['admin', 'operator', 'user', 'publisher'].includes(id)
            )
        )
            reasons.push('custom roles ignored');
        if (reasons.length) accessReview.push({ id: String(user._id), reasons });
    }
    const configuration = await inspectConfiguration(db, failures, runtime);
    // A standalone preflight is read-only. The coordinator inventories once under its lease.
    const legacyMediaFailures = await inspectMedia(db, failures);
    if (!failures.length && !ownHold) await runtime?.checkLocalTiles?.(db);
    const mediaImport =
        !ownHold && !failures.length && configuration.importMedia
            ? await runtime?.importMedia?.(db, false, async () => {})
            : undefined;
    const workingCopies = backgrounds.filter((r) => r.action === 'moved').length;
    return {
        database: db.databaseName,
        installation,
        legacyJobs: await inspectLegacyJobs(db, failures, runtime),
        legacyMediaFailures,
        historyWarnings: await inspectHistory(db, failures),
        signage: await inspectSignage(
            db,
            repos.signageSlideshows.readForUpgrade(),
            freezePublications
        ),
        configuration,
        mediaImport,
        registration: await registrationPlan(
            db,
            failures,
            registrationChoice,
            runtime?.settings.VITE_BASE_URL
        ),
        schemas,
        history: await historyPlan(db, installation.version < 4),
        unnumberedVersions,
        retireAuditExpiry: auditExpiry.retire,
        retireSignageIndex: signage.retire,
        accounts,
        accessReview,
        freezePublications,
        legacyPublications,
        recoverDrafts: await legacyDrafts(db, failures),
        bindings,
        clearLive,
        releases: releases.plan.length,
        workingCopies,
        backgrounds,
        protectedBackgrounds: backgrounds.filter((row) => row.action === 'kept').length,
        failures
    };
}

export async function applyUpgrade(
    db: Db,
    compact = true,
    registrationChoice?: string,
    runtime?: UpgradeRuntime,
    ownership?: (phase?: 'applying' | 'verifying') => Promise<void>,
    coordinatorHold?: string
) {
    const check = async (ownHold?: string) => {
        const plan = await planUpgrade(db, registrationChoice, runtime, ownHold);
        if (plan.failures.length) throw Error(plan.failures.join('\n'));
        if (runtime && plan.signage.review.length && !runtime.acknowledgeSignage)
            throw Error(
                'Review unplayable signage before applying. Repair it or pass --acknowledge-signage.'
            );
        if (plan.configuration.unverified.length && runtime)
            throw Error(plan.configuration.unverified.join('\n'));
        if (!runtime)
            throw Error('Supply the resolved gateway settings before applying the upgrade.');
        return plan;
    };
    const initial = await check(coordinatorHold);
    const ordered = (rows: typeof initial.backgrounds) =>
        rows.slice().sort((a, b) => a.id.localeCompare(b.id));
    const holds = db.collection<{ _id: string; reason: string }>('vizzyEditingHolds');
    const lock = { _id: 'editing', reason: 'offline-upgrade-' + crypto.randomUUID() };
    if (!ownership) await holds.insertOne(lock, { writeConcern: { w: 'majority' } });
    try {
        const before = await check(coordinatorHold ?? lock.reason);
        if (!isDeepStrictEqual(ordered(initial.backgrounds), ordered(before.backgrounds)))
            throw Error('Background conversion plan changed before apply');
        await runtime?.checkLocalTiles?.(db);
        await runtime?.checkStorage?.(before.configuration.importMedia);
        await ownership?.('applying');
        if (before.configuration.importMedia) {
            await runtime?.importMedia?.(db, true, async () => {
                await ownership?.();
            });
            await ownership?.();
        }
        if (before.registration.action === 'initialize') {
            const key = ALLOWED_DOMAINS_KEY;
            await db.collection('config').updateOne(
                { key },
                {
                    $setOnInsert: {
                        key,
                        value: before.registration.domains,
                        encrypted: false,
                        version: 1,
                        updatedBy: 'installation-upgrade',
                        updatedAt: new Date().toISOString()
                    }
                },
                { upsert: true, writeConcern: { w: 'majority' } }
            );
        }
        const repos = createCollections(db);
        await repos.audits.retireExpiry();
        await repos.signageSlideshows.ensureIndexes();
        await recordMediaFailures(db);
        for (const repo of Object.values(repos)) {
            await ownership?.();
            await repo.upgradeSchema(true);
        }
        for (const job of before.legacyJobs)
            if (job.action === 'adopt') {
                await ownership?.();
                await adoptLegacyJob(db, job.id, runtime!);
            }
        const frozen = new Set<string>();
        for (const id of before.freezePublications) {
            await ownership?.();
            frozen.add(await freezePublication(db, id));
        }
        for (const draft of before.recoverDrafts) {
            await ownership?.();
            await recoverDraft(db, draft);
        }
        await ownership?.();
        const releases = await numberExistingReleases(db, true);
        if (releases.refused.length) throw Error('Release numbering refused');
        await pairHistoricalSnapshots(db, ownership, initial.installation.version < 4);
        const numbered = await numberVersions(db, true);
        if (numbered.failures.length) throw Error(numbered.failures.join('\n'));
        await repos.versions.ensureIndexes();
        await ownership?.();
        await capturePublications(db);
        await new RolesCollection(db).migrate();
        await repos.walls.upgradeLegacyBindings();
        await ownership?.();
        if (compact) {
            const actual = (
                await moveStoredBackgrounds(db, false, false, before.freezePublications)
            ).filter((row) => !frozen.has(row.id));
            if (!isDeepStrictEqual(ordered(actual), ordered(before.backgrounds)))
                throw Error('Background invalidations changed during upgrade');
            await ownership?.();
            await moveStoredBackgrounds(db, true, false, before.freezePublications);
        }
        await ownership?.('verifying');
        const after = await check(coordinatorHold ?? lock.reason);
        if (
            Object.values(after.schemas).some(Boolean) ||
            after.legacyJobs.some((job) => job.action === 'adopt') ||
            after.legacyMediaFailures ||
            after.retireAuditExpiry ||
            after.retireSignageIndex ||
            after.freezePublications.length ||
            after.recoverDrafts.length ||
            after.unnumberedVersions ||
            after.history.unpaired.length ||
            after.history.review.length ||
            after.releases ||
            after.accounts ||
            after.bindings ||
            (compact && after.workingCopies)
        )
            throw Error('Upgrade incomplete. Keep writers stopped and retry.');
        return after;
    } finally {
        if (!ownership) await holds.deleteOne(lock, { writeConcern: { w: 'majority' } });
    }
}
