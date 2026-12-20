import { type Db, type Document, ObjectId } from 'mongodb';

import { createCollections, numberExistingReleases, moveStoredBackgrounds } from './index';
import { RolesCollection } from './roles.collection';
import { migrateProjectV1ToV2 } from './stageMigrations';

async function checkReferences(db: Db) {
    const failures: string[] = [];
    const commits = db.collection('commits');
    async function reference(project: unknown, id: unknown, stage?: string, slide?: string) {
        const key = String(id);
        const found =
            ObjectId.isValid(key) &&
            (await commits.findOne(
                { _id: new ObjectId(key) },
                { projection: { projectId: 1, stageId: 1, 'content.slides.id': 1 } }
            ));
        if (
            !found ||
            String(found.projectId) !== String(project) ||
            (stage && (found.stageId ?? 'main') !== stage) ||
            (slide && !found.content?.slides?.some((s: Document) => s.id === slide))
        )
            failures.push('Unresolved reference ' + key + ' in ' + String(project));
    }
    for await (const row of db.collection('projects').find({})) {
        if (row.customPort != null) failures.push('Replace customPort on ' + String(row._id));
        const project = (row._version ?? 0) < 2 ? migrateProjectV1ToV2(row) : row;
        if (!project.stages?.some((stage: Document) => stage.id === project.defaultStageId))
            failures.push('Invalid default stage on ' + String(row._id));
        for (const stage of project.stages ?? []) {
            for (const id of [stage.headCommitId, stage.publishedCommitId])
                if (id) await reference(row._id, id, stage.id);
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
        else await reference(wall.boundProjectId, wall.boundCommitId, undefined, wall.boundSlideId);
    }
    return { failures, bindings, clearLive };
}

/** Main to Studio, offline only. The plan is derived from durable data on every retry. */
export async function planUpgrade(db: Db) {
    const repos = createCollections(db);
    const schemas: Record<string, number> = {};
    for (const repo of Object.values(repos))
        schemas[repo.collectionName] = await repo.upgradeSchema();
    const { failures, bindings, clearLive } = await checkReferences(db);
    const signage = await repos.signageSlideshows.checkUpgrade();
    failures.push(...signage.failures);
    const unsupported = await db.collection('commits').findOne(
        {
            $or: [
                { 'content.slideSchema': { $exists: true, $nin: [1, 2] } },
                { 'content.slideSchema': 2, 'content.slides.layers.type': 'background' }
            ]
        },
        { projection: { _id: 1 } }
    );
    if (unsupported)
        failures.push('Unknown or inconsistent slide schema on ' + String(unsupported._id));
    if (await db.collection('user').findOne({ permissionsVersion: { $exists: true, $ne: 1 } }))
        failures.push('Unsupported permissions version');
    if (
        await db
            .collection('vizzyClusterMembers')
            .findOne({ $expr: { $gt: ['$expires', '$$NOW'] } })
    )
        failures.push('Stop gateways and wait for membership expiry');
    const releases = await numberExistingReleases(db, false);
    for (const refusal of releases.refused) failures.push(refusal.key + ' ' + refusal.reason);
    const backgrounds = await moveStoredBackgrounds(db, false);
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
    const workingCopies = backgrounds.filter((r) => r.action === 'moved').length;
    return {
        database: db.databaseName,
        schemas,
        retireSignageIndex: signage.retire,
        accounts,
        accessReview,
        bindings,
        clearLive,
        releases: releases.plan.length,
        workingCopies,
        protectedBackgrounds: backgrounds.length - workingCopies,
        failures
    };
}

export async function applyUpgrade(db: Db, compact = false) {
    const check = async () => {
        const plan = await planUpgrade(db);
        if (plan.failures.length) throw Error(plan.failures.join('\n'));
        return plan;
    };
    await check();
    const holds = db.collection<{ _id: string; reason: string }>('vizzyEditingHolds');
    const lock = { _id: 'editing', reason: 'offline-upgrade-' + crypto.randomUUID() };
    await holds.insertOne(lock, { writeConcern: { w: 'majority' } });
    try {
        await check();
        const repos = createCollections(db);
        await repos.signageSlideshows.ensureIndexes();
        for (const repo of Object.values(repos)) await repo.upgradeSchema(true);
        const releases = await numberExistingReleases(db, true);
        if (releases.refused.length) throw Error('Release numbering refused');
        await new RolesCollection(db).migrate();
        await repos.walls.upgradeLegacyBindings();
        if (compact) await moveStoredBackgrounds(db, true);
        const after = await check();
        if (
            Object.values(after.schemas).some(Boolean) ||
            after.retireSignageIndex ||
            after.releases ||
            after.accounts ||
            after.bindings ||
            (compact && after.workingCopies)
        )
            throw Error('Upgrade incomplete. Keep writers stopped and retry.');
        return after;
    } finally {
        await holds.deleteOne(lock, { writeConcern: { w: 'majority' } });
    }
}
