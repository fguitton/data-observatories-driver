import { versionSlides } from '@repo/db/collections';
import { getConfigValue } from '@repo/db/config';
import type {
    AuthContext,
    AuditResourceType,
    CommitDocument,
    ProjectStage
} from '@repo/db/documents';
import {
    StageLayout,
    stageLayoutsEqual,
    type Collaborator,
    type CollaboratorRole,
    type ProjectVisibility,
    type SnapGrid
} from '@repo/db/schema';
import type { ClientSession } from 'mongodb';
import '@tanstack/react-start/server-only';

import { requireDisplayLayout } from '~/lib/displayLayout';
import { formatNameFor } from '~/lib/projectRole';
import { unversioned } from '~/lib/versions';
import type { AuditExecutionContextInput } from '~/server/audit';

import { getCluster } from './cluster/access';
import {
    endGalleryPresentations,
    notifyGalleryWithdrawal,
    galleryTransaction
} from './galleryPresentations';
import { firstSlideContent, experimentStart } from './workspace/saveVersion';
import { retrySlideCopy } from './yjs/retrySlideCopy';
import { recordSlides } from './yjs/slideHistory';

interface CreateProjectInput {
    name: string;
    authorOrganisation: string;
    description: string;
    tags: string[];
    visibility: ProjectVisibility;
    heroImages: string[];
    customControlUrl?: string | null;
    customRenderUrl?: string | null;
    customRenderCompat: boolean;
    customRenderProxy: boolean;
    collaborators: Collaborator[];
    /** The wall format the project starts with, chosen from the facility's walls (decision 104). */
    layout: StageLayout;
}

interface UpdateProjectInput {
    expected?: Record<string, unknown>;
    id: string;
    name?: string;
    authorOrganisation?: string;
    description?: string;
    tags?: string[];
    visibility?: ProjectVisibility;
    heroImages?: string[];
    customControlUrl?: string;
    customRenderUrl?: string;
    customRenderCompat?: boolean;
    customRenderProxy?: boolean;
    collaborators?: Array<{ email: string; role: CollaboratorRole }>;
}

export interface StageLayoutLimits {
    maxColumns: number;
    maxRows: number;
}

export type AuditOutcome = 'success' | 'denied' | 'failure' | 'error';

export interface ProjectAuditCursor {
    createdAt: number;
    id: string;
}

export interface ProjectAuditListInput {
    limit?: number;
    cursor?: ProjectAuditCursor | null;
    outcomes?: AuditOutcome[];
    actions?: string[];
    actorIds?: string[];
    resourceTypes?: AuditResourceType[];
    reasonCodes?: string[];
    operation?: string;
    surface?: 'http' | 'serverfn' | 'ws' | 'yjs' | 'job' | 'system' | 'unknown' | null;
    fromCreatedAt?: number;
    toCreatedAt?: number;
}

import {
    runCommitPersistenceTask,
    scopedState,
    updateProjectCustomRenderSettings,
    updateRuntimeStageLayout
} from '~/lib/busState';
import { KeyedSerialQueue } from '~/lib/scopePersistence';
import { isSnapGridFor } from '~/lib/snapGrid';
import { revokeUploadToken, uploadOwnerForRevocation } from '~/lib/uploadTokens';
import { logAuditSuccess } from '~/server/audit';
import { dbCol, collections } from '~/server/collections';
import { listWallLayoutTemplates } from '~/server/displayLayouts';

export interface ProjectAuditContext {
    authContext?: AuthContext | null;
    executionContext?: AuditExecutionContextInput | null;
}

function withProjectAuditContext(auditContext?: ProjectAuditContext) {
    return {
        authContext: auditContext?.authContext ?? null,
        executionContext: auditContext?.executionContext ?? null
    };
}

function tokenHint(token: string): string {
    const trimmed = token.trim();
    if (!trimmed) return 'token:unknown';
    return `token:...${trimmed.slice(-8)}`;
}

function normalizeAssetFilename(value: unknown): string | null {
    if (typeof value !== 'string' || value.length === 0) return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    const noQuery = trimmed.split('?')[0]?.split('#')[0] ?? trimmed;
    if (noQuery.startsWith('/api/assets/')) {
        const filename = noQuery.slice('/api/assets/'.length);
        return filename || null;
    }
    return noQuery;
}

export function getDefaultStage(project: { defaultStageId: string; stages: ProjectStage[] }) {
    return project.stages.find((stage) => stage.id === project.defaultStageId) ?? null;
}

export function getProjectStage(
    project: { stages: ProjectStage[] },
    stageId: string
): ProjectStage {
    const stage = project.stages.find(({ id }) => id === stageId);
    if (!stage) throw new Error('This presentation no longer exists.');
    return stage;
}

export async function getStageLayoutLimits(): Promise<StageLayoutLimits> {
    const [configuredColumns, configuredRows] = await Promise.all([
        getConfigValue<number>('stage.maxColumns'),
        getConfigValue<number>('stage.maxRows')
    ]);
    return {
        maxColumns:
            typeof configuredColumns === 'number' &&
            Number.isInteger(configuredColumns) &&
            configuredColumns > 0
                ? configuredColumns
                : 16,
        maxRows:
            typeof configuredRows === 'number' &&
            Number.isInteger(configuredRows) &&
            configuredRows > 0
                ? configuredRows
                : 4
    };
}

async function validateStageLayout(
    layoutInput: StageLayout,
    existingLayout?: StageLayout
): Promise<StageLayout> {
    const layout = StageLayout.parse(layoutInput);
    const limits = await getStageLayoutLimits();
    const unchangedGrandfathered =
        existingLayout !== undefined && stageLayoutsEqual(existingLayout, layout);
    if (!unchangedGrandfathered && layout.columns > limits.maxColumns) {
        throw new Error(`Use ${limits.maxColumns} columns or fewer.`);
    }
    if (!unchangedGrandfathered && layout.rows > limits.maxRows) {
        throw new Error(`Stage rows cannot exceed ${limits.maxRows}`);
    }
    return layout;
}

export async function listProjects(userEmail: string, includeArchived = false) {
    const filter: Record<string, unknown> = { 'collaborators.email': userEmail };
    if (!includeArchived) {
        filter.deletedAt = { $exists: false };
    }
    const projects = await dbCol.projects.find(filter, { sort: { updatedAt: -1 } });
    return projects;
}

export async function listPublishedProjects(viewerEmail?: string | null) {
    const projectDocs = await dbCol.projects.find(
        { deletedAt: { $exists: false } },
        { sort: { updatedAt: -1 } }
    );

    const visibleProjects = projectDocs
        .filter((project) => {
            if (!project.stages.some((stage) => !stage.archivedAt && stage.publishedCommitId))
                return false;
            if (project.visibility === 'public') return true;
            if (!viewerEmail) return false;
            return project.collaborators.some((collaborator) => collaborator.email === viewerEmail);
        })
        .map((project) => ({
            ...project,
            stages: project.stages.map((stage) => ({
                ...stage,
                ...(!stage.archivedAt && stage.publishedCommitId
                    ? {
                          stillUrl:
                              '/api/still?' +
                              new URLSearchParams({
                                  project: project.id,
                                  commit: stage.publishedCommitId
                              })
                      }
                    : {})
            }))
        }));

    const heroFilenames = Array.from(
        new Set(
            visibleProjects
                .map((project) => normalizeAssetFilename(project.heroImages?.[0]))
                .filter((value): value is string => Boolean(value))
        )
    );

    if (heroFilenames.length === 0) return visibleProjects;

    const heroAssets = await dbCol.assets.findBlurhashMetaByUrls(heroFilenames);

    const heroMetaByFilename = new Map<string, { blurhash?: string; sizes?: number[] }>();
    for (const asset of heroAssets) {
        const filename = normalizeAssetFilename(asset.url);
        if (!filename) continue;
        heroMetaByFilename.set(filename, {
            blurhash: typeof asset.blurhash === 'string' ? asset.blurhash : undefined,
            sizes: Array.isArray(asset.sizes)
                ? asset.sizes.filter((size): size is number => typeof size === 'number')
                : undefined
        });
    }

    return visibleProjects.map((project) => {
        const heroImageMeta = (Array.isArray(project.heroImages) ? project.heroImages : [])
            .map((src) => {
                const filename = normalizeAssetFilename(src);
                const meta = filename ? heroMetaByFilename.get(filename) : undefined;
                return { src, blurhash: meta?.blurhash, sizes: meta?.sizes };
            })
            .filter((entry) => Boolean(entry.src));
        const firstHeroMeta = heroImageMeta[0];
        return {
            ...project,
            heroImageBlurhash: firstHeroMeta?.blurhash,
            heroImageSizes: firstHeroMeta?.sizes,
            heroImageMeta
        };
    });
}

export async function listKnownTags(userEmail: string): Promise<string[]> {
    const tagArrays = await dbCol.projects.findTagsByUser(userEmail);

    const usage = new Map<string, number>();
    for (const tags of tagArrays) {
        const tagList = Array.isArray(tags) ? tags : [];
        for (const raw of tagList) {
            if (typeof raw !== 'string') continue;
            const tag = raw.trim().toLowerCase();
            if (!tag) continue;
            usage.set(tag, (usage.get(tag) ?? 0) + 1);
        }
    }

    return Array.from(usage.entries())
        .sort((a, b) => (b[1] === a[1] ? a[0].localeCompare(b[0]) : b[1] - a[1]))
        .map(([tag]) => tag);
}

export async function listAssets(projectId: string) {
    const project = await getProject(projectId);
    if (!project) throw new Error('Project not found');

    const [projectDocs, publicDocs] = await Promise.all([
        dbCol.assets.findByProject(projectId, false, { sort: { createdAt: -1 } }),
        dbCol.assets.findPublic(false, { sort: { createdAt: -1 } })
    ]);

    const projectIds = new Set(projectDocs.map((a) => a.id));
    const publicAssets = publicDocs.filter((d) => !projectIds.has(d.id));

    return [...projectDocs, ...publicAssets];
}

export async function listAssetsByUrlsForPicker(projectId: string, urls: string[]) {
    const project = await getProject(projectId);
    if (!project) throw new Error('Project not found');

    const normalizedUrls = Array.from(
        new Set(
            urls
                .map((value) => normalizeAssetFilename(value))
                .filter((value): value is string => Boolean(value))
        )
    );

    if (normalizedUrls.length === 0) return [];

    return dbCol.assets.findByProjectOrPublicUrls(projectId, normalizedUrls, true);
}

export async function getProject(id: string) {
    const project = await dbCol.projects.findById(id);
    if (!project) return null;
    return project;
}

export async function getCommit(id: string) {
    const commit = await dbCol.commits.findById(id);
    if (!commit) return null;
    return commit;
}

export async function createProject(
    input: CreateProjectInput,
    userEmail: string,
    auditContext?: ProjectAuditContext
) {
    const { layout: requested, ...fields } = input;
    const walls = await listWallLayoutTemplates();
    requireDisplayLayout(requested, walls);
    const layout = await validateStageLayout(requested);
    const created = await dbCol.projects.insert({
        ...fields,
        collaborators: [{ email: userEmail, role: 'owner' as const }, ...input.collaborators],
        visibility: input.visibility ?? 'private',
        defaultStageId: 'main',
        stages: [
            {
                id: 'main',
                name: formatNameFor(layout, walls),
                order: 0,
                layout,
                headCommitId: null,
                publishedCommitId: null
            }
        ],
        createdBy: userEmail
    });

    await logAuditSuccess({
        action: 'PROJECT_CREATED',
        actorId: userEmail,
        projectId: created.id,
        resourceType: 'project',
        resourceId: created.id,
        changes: { name: input.name },
        ...withProjectAuditContext(auditContext)
    });

    process.__BROADCAST_PROJECTS_CHANGED__?.(created.id);
    return created;
}

export async function updateProject(
    input: UpdateProjectInput,
    userEmail: string,
    auditContext?: ProjectAuditContext
) {
    const { id: projectId, expected, ...updates } = input;
    const existing = await dbCol.projects.findById(projectId);
    if (!existing) throw new Error('Project not found');

    // Apply general field updates
    const result = expected
        ? await dbCol.projects.patchMetadata(projectId, updates, expected)
        : await dbCol.projects.update(projectId, updates as any);
    if (expected && !result)
        throw Error(
            'Someone else changed this project. Reload to see their changes; then save again.'
        );
    if (!result) throw new Error('Couldn’t save. Your changes are still here. Try again.');

    await logAuditSuccess({
        action: 'PROJECT_UPDATED',
        actorId: userEmail,
        projectId,
        resourceType: 'project',
        resourceId: projectId,
        changes: updates,
        ...withProjectAuditContext(auditContext)
    });

    // Live-push custom render settings changes to any bound walls
    if (
        'customRenderUrl' in updates ||
        'customRenderCompat' in updates ||
        'customRenderProxy' in updates
    ) {
        getCluster()?.relay({ kind: 'project_runtime', projectId });
        updateProjectCustomRenderSettings(
            projectId,
            'customRenderUrl' in updates
                ? updates.customRenderUrl || undefined
                : (existing.customRenderUrl ?? undefined),
            updates.customRenderCompat,
            updates.customRenderProxy
        );
    }

    process.__BROADCAST_PROJECTS_CHANGED__?.(projectId);
    // Re-fetch to get the latest state after both updates
    const updated = await dbCol.projects.findById(projectId);
    if (!updated) throw new Error('Project not found after update');
    return updated;
}

const stageWriteQueue = new KeyedSerialQueue<string>();

export function createStage(...args: Parameters<typeof createStageSerialized>) {
    return stageWriteQueue.run(args[0], () => createStageSerialized(...args));
}

export function updateStage(...args: Parameters<typeof updateStageSerialized>) {
    return stageWriteQueue.run(args[0], () => updateStageSerialized(...args));
}

async function createStageSerialized(
    projectId: string,
    input: { name: string; layout: StageLayout },
    userEmail: string,
    auditContext?: ProjectAuditContext
) {
    const project = await dbCol.projects.findById(projectId);
    if (!project) throw new Error('Project not found');
    requireDisplayLayout(input.layout, await listWallLayoutTemplates());
    const layout = await validateStageLayout(input.layout);
    const duplicate = project.stages.some(
        (stage) => !stage.archivedAt && stageLayoutsEqual(stage.layout, layout)
    );
    if (duplicate) throw new Error('Another presentation already uses this display size.');

    const stage: ProjectStage = {
        id: crypto.randomUUID(),
        name: input.name.trim(),
        order: Math.max(-1, ...project.stages.map(({ order }) => order)) + 1,
        layout,
        headCommitId: null,
        publishedCommitId: null
    };
    if (!stage.name) throw new Error('Give the presentation a name.');

    const updated = await dbCol.projects.replaceStages(
        projectId,
        [...project.stages, stage],
        project.defaultStageId,
        project
    );
    if (!updated)
        throw new Error('Someone else changed the presentations. Reload, then save again.');

    await logAuditSuccess({
        action: 'STAGE_CREATED',
        actorId: userEmail,
        projectId,
        resourceType: 'project',
        resourceId: projectId,
        changes: { stageId: stage.id, name: stage.name, layout },
        ...withProjectAuditContext(auditContext)
    });
    process.__BROADCAST_PROJECTS_CHANGED__?.(projectId);
    return stage;
}

async function updateStageSerialized(
    projectId: string,
    stageId: string,
    input: { name?: string; layout?: StageLayout; snapGrid?: SnapGrid },
    userEmail: string,
    auditContext?: ProjectAuditContext
) {
    const project = await dbCol.projects.findById(projectId);
    if (!project) throw new Error('Project not found');
    const existingStage = getProjectStage(project, stageId);
    if (existingStage.archivedAt)
        throw new Error('This presentation is archived, so it can’t be changed.');

    if (input.layout)
        requireDisplayLayout(input.layout, await listWallLayoutTemplates(), existingStage.layout);
    const layout = input.layout
        ? await validateStageLayout(input.layout, existingStage.layout)
        : existingStage.layout;
    const duplicate = project.stages.some(
        (stage) =>
            stage.id !== stageId && !stage.archivedAt && stageLayoutsEqual(stage.layout, layout)
    );
    if (duplicate) throw new Error('Another presentation already uses this display size.');

    const name = input.name === undefined ? existingStage.name : input.name.trim();
    if (!name) throw new Error('Give the presentation a name.');
    if (input.snapGrid && !isSnapGridFor(layout, input.snapGrid))
        throw new Error('The snap grid must divide each screen into whole pixels.');
    // Decision 87: the grid is kept with the format. One that no longer fits a changed layout
    // is dropped, so the stage snaps to the default again.
    const grid = input.snapGrid ?? existingStage.snapGrid;
    const snapGrid = grid && isSnapGridFor(layout, grid) ? grid : undefined;
    const stages = project.stages.map((stage) => {
        if (stage.id !== stageId) return stage;
        const { snapGrid: _old, ...rest } = stage;
        return { ...rest, name, layout, ...(snapGrid ? { snapGrid } : {}) };
    });
    const updated = await dbCol.projects.replaceStages(
        projectId,
        stages,
        project.defaultStageId,
        project
    );
    if (!updated)
        throw new Error('Someone else changed the presentations. Reload, then save again.');
    if (!stageLayoutsEqual(existingStage.layout, layout)) {
        updateRuntimeStageLayout(projectId, stageId, layout);
        getCluster()?.relay({ kind: 'project_runtime', projectId, stageId });
    }

    await logAuditSuccess({
        action: 'STAGE_UPDATED',
        actorId: userEmail,
        projectId,
        resourceType: 'project',
        resourceId: projectId,
        changes: { stageId, name, layout, snapGrid: snapGrid ?? null },
        ...withProjectAuditContext(auditContext)
    });
    process.__BROADCAST_PROJECTS_CHANGED__?.(projectId);
    return getProjectStage(updated, stageId);
}

export async function archiveProject(
    id: string,
    userEmail: string,
    auditContext?: ProjectAuditContext
) {
    const existing = await dbCol.projects.findById(id);
    if (!existing) throw new Error('Project not found');

    const ended = await galleryTransaction(async (session) => {
        await dbCol.projects.softDelete(id, userEmail, session);
        return endGalleryPresentations(
            { projectId: id, actorId: userEmail, cause: 'archived' },
            session
        );
    });

    await logAuditSuccess({
        action: 'PROJECT_ARCHIVED',
        actorId: userEmail,
        projectId: id,
        resourceType: 'project',
        resourceId: id,
        changes: { deletedAt: true },
        ...withProjectAuditContext(auditContext)
    });
    // Archived, it leaves the Gallery and its Gallery presentations end too (decision 121).
    await notifyGalleryWithdrawal(ended);

    process.__BROADCAST_PROJECTS_CHANGED__?.(id);
}

/** Moves a file to Trash: it stays restorable until an operator empties Trash (AUT-61). */
export async function removeAsset(
    assetId: string,
    userEmail: string,
    auditContext?: ProjectAuditContext
) {
    const asset = await dbCol.assets.findById(assetId);
    if (!asset || asset.deletedAt) throw new Error('Asset not found');

    const project = await getProject(asset.projectId.toString());
    if (!project) throw new Error('Project not found');

    await dbCol.assets.softDelete(assetId, userEmail);
    await logAuditSuccess({
        action: 'ASSET_TRASHED',
        actorId: userEmail,
        projectId: asset.projectId,
        resourceType: 'asset',
        resourceId: assetId,
        ...withProjectAuditContext(auditContext)
    });
}

export async function restoreProject(
    id: string,
    userEmail: string,
    auditContext?: ProjectAuditContext
) {
    const existing = await dbCol.projects.findById(id);
    if (!existing) throw new Error('Project not found');

    await dbCol.projects.updateRaw(id, {
        $set: { updatedAt: Date.now(), _version: dbCol.projects.currentVersion },
        $unset: { deletedAt: '', deletedBy: '' }
    });

    await logAuditSuccess({
        action: 'PROJECT_RESTORED',
        actorId: userEmail,
        projectId: id,
        resourceType: 'project',
        resourceId: id,
        changes: { deletedAt: false },
        ...withProjectAuditContext(auditContext)
    });

    process.__BROADCAST_PROJECTS_CHANGED__?.(id);
}

export type PublicationResult =
    | { changed: false }
    | { changed: true; now: string | null; before: string | null };

export async function publishCommit(
    projectId: string,
    stageId: string,
    commitId: string | null,
    userEmail: string,
    auditContext?: ProjectAuditContext,
    expectedPublished?: string | null,
    expectedPrimary?: boolean
): Promise<PublicationResult> {
    const existing = await dbCol.projects.findById(projectId);
    if (!existing) throw new Error('Project not found');
    const stage = getProjectStage(existing, stageId);
    if (stage.archivedAt)
        throw new Error('This presentation is archived, so it can’t be published.');
    const published = stage.publishedCommitId ?? null;
    if (published === commitId) return { changed: false };
    // The compare-and-set confirms which release this request replaced.
    const before = expectedPublished === undefined ? published : expectedPublished;

    let sourceCommit: string | null = null;
    if (commitId) {
        const commit = await dbCol.commits.findById(commitId);
        if (!commit) throw new Error('This version no longer exists.');
        if (commit.projectId !== projectId || commit.stageId !== stageId) {
            throw new Error('This version belongs to a different presentation.');
        }
        // Only saved versions are published (decision 91); the working copy never is.
        if (commit.isMutableHead)
            throw Error('Save a version first (⌘S), then publish that version.');
        if (commit.isAutoSave) throw Error('Save a version first (⌘S), then publish it.');
        // A version holds the slides and the code (VER-01). One whose code or slides didn't
        // build is never published, nor one with code that hasn't built yet (VER-12).
        const name = (await publishVersionName(projectId, stageId, commitId)) ?? 'This version';
        const version = commit.versionId ? await dbCol.versions.findById(commit.versionId) : null;
        if (!version || version.build.status === 'historical') throw Error(unversioned(name));
        const slides = await versionSlides(dbCol.commits, version, commit);
        if (!slides) throw Error('The saved version does not match these slides.');
        if (version.sourceCommit === null && version.build.status === 'pending') {
            const { canvasBuild } = await import('./workspace/saveVersion');
            version.build = await dbCol.versions.setBuild(version.id, canvasBuild(slides));
        }
        if (version.build.status === 'failed')
            throw Error(
                name +
                    ' didn’t build, so it can’t be published: ' +
                    version.build.error +
                    ' Publish an earlier version, or fix the code and save a new version.'
            );
        if (version.build.status !== 'passed')
            throw Error(
                name +
                    ' hasn’t built yet, so it can’t be published. Preview it in Publish… to build it.'
            );
        sourceCommit = version.sourceCommit;
    }

    let releaseNumber: number | undefined;

    if (commitId) {
        const saved = await dbCol.commits.findById(commitId);
        if (!saved || saved.isMutableHead || saved.isAutoSave)
            throw Error('Choose a saved version to publish.');
        const release = await collections.workspace.releases.findOne({
            _id: commitId,
            project: projectId,
            stage: stageId
        });
        if (release && release.source !== sourceCommit)
            throw Error('The release source differs from the saved version.');
        if (!release && sourceCommit) throw Error('Review the release before publishing it.');
        if (release)
            await (
                await import('./workspace/review')
            ).validatePinned(projectId, saved.content, release);
        await dbCol.commits.sealRelease(commitId, release?.artifact ?? null);
    }
    const publish = (session?: ClientSession) =>
        dbCol.projects.setStagePublishedCommit(
            projectId,
            stageId,
            commitId,
            before,
            expectedPrimary ?? existing.defaultStageId === stageId,
            session
        );
    // The release number is given in the same transaction as the publish, so a refused publish
    // takes no number (decision 92).
    const change = {
        project: projectId,
        format: stageId,
        by: userEmail,
        before
    };
    if (commitId) releaseNumber = await dbCol.commits.publishRelease(commitId, publish, change);
    else {
        let ended: string[] = [];
        await dbCol.commits.withdrawRelease(change, async (session) => {
            await publish(session);
            ended = await endGalleryPresentations(
                { projectId, stageId, actorId: userEmail, cause: 'unpublished' },
                session
            );
        });
        await notifyGalleryWithdrawal(ended);
    }

    await logAuditSuccess({
        action: commitId ? 'STAGE_PUBLISHED' : 'STAGE_UNPUBLISHED',
        actorId: userEmail,
        projectId,
        resourceType: 'project',
        resourceId: projectId,
        changes: {
            stageId,
            publishedCommitId: commitId,
            ...(releaseNumber ? { releaseNumber } : {})
        },
        ...withProjectAuditContext(auditContext)
    });

    process.__BROADCAST_PROJECTS_CHANGED__?.(projectId);
    (await import('./workspace/studioBus')).projectUpdate(projectId, {
        kind: 'published',
        branch: ''
    });

    if (commitId) {
        void import('./capture/schedule')
            .then((m) => m.schedulePublication(commitId))
            .catch(() => console.warn('[Capture] Could not queue publication'));
        // The people who asked for this format to be published are told (row 26).
        const user = await collections.users.findOne(
            { email: userEmail },
            { projection: { name: 1 } }
        );
        const { tellRequesters } = await import('./publishRequests');
        await tellRequesters({
            projectId,
            stageId,
            by: user?.name?.trim() || userEmail,
            version: await publishVersionName(projectId, stageId, commitId)
        }).catch((error) => console.warn('[Publish] Could not answer publish requests', error));
    }

    return { changed: true, now: commitId, before };
}

/**
 * "Version 3", using the project's permanent version number. A working copy is never published,
 * so it has no name here.
 */
export async function publishVersionName(projectId: string, stageId: string, commitId: string) {
    const rows = await dbCol.commits.findByProjectStage(projectId, stageId, {
        projection: {
            _id: 1,
            versionId: 1,
            createdAt: 1,
            isMutableHead: 1,
            isAutoSave: 1,
            projectId: 1
        }
    });
    const target = rows.find((c) => c.id === commitId);
    if (!target || target.isMutableHead || target.isAutoSave) return null;
    if (target.versionId) {
        const paired = await dbCol.versions.findById(target.versionId);
        if (paired?.projectId === projectId && paired.number) return 'Version ' + paired.number;
    }
    const number = rows.filter(
        (c) => !c.isMutableHead && !c.isAutoSave && c.createdAt <= target.createdAt
    ).length;
    return 'Version ' + number;
}

/**
 * Publish a custom-render project by creating a sentinel commit (one empty slide, no layers)
 * and marking it as the published commit. If already published, this is a no-op.
 */
export async function publishCustomRenderProject(
    projectId: string,
    expectedStage: string,
    userEmail: string,
    auditContext?: ProjectAuditContext
): Promise<PublicationResult> {
    const existing = await dbCol.projects.findById(projectId);
    if (!existing) throw new Error('Project not found');
    if (!existing.customRenderUrl)
        throw new Error('This project doesn’t show a web page instead of slides.');
    const stage = getDefaultStage(existing);
    if (!stage) throw new Error('Default stage not found');

    if (stage.id !== expectedStage)
        throw new Error('The Gallery presentation changed. Reload, then publish again.');
    if (stage.publishedCommitId) return { changed: false };

    // The web page is what shows, so the saved version holds one empty slide and no code. Only
    // saved versions are published (decision 91): it is saved as one, as Save version would.
    const message = 'Published (custom render)';
    const versionId = dbCol.versions.newId();
    await dbCol.versions.ensureIndexes();
    const sentinel = await collections.workspace.client.withSession((session) =>
        session.withTransaction(
            async () => {
                const commit = await dbCol.commits.insert(
                    {
                        projectId,
                        stageId: stage.id,
                        parentId: null,
                        authorEmail: userEmail,
                        message,
                        content: firstSlideContent(),
                        isAutoSave: false,
                        isMutableHead: false,
                        versionId
                    },
                    session
                );
                await dbCol.versions.stage(session, versionId, {
                    projectId,
                    branch: '',
                    kind: 'save',
                    git: false,
                    message,
                    authorEmail: userEmail,
                    snapshots: [{ stageId: stage.id, commitId: commit.id }],
                    sourceCommit: null,
                    build: { status: 'passed' }
                });
                return commit;
            },
            { writeConcern: { w: 'majority' } }
        )
    );

    return publishCommit(projectId, stage.id, sentinel.id, userEmail, auditContext, null, true);
}

/**
 * Ensure a project has a mutable HEAD commit. Creates one if missing or migrates
 * legacy immutable heads. Returns the stable HEAD commit ID.
 */
export async function ensureMutableHead(
    projectId: string,
    requestedStageId: string | undefined,
    userEmail: string,
    auditContext?: ProjectAuditContext
): Promise<string> {
    const project = await dbCol.projects.findById(projectId);
    if (!project) throw new Error('Project not found');
    const stageId = requestedStageId ?? project.defaultStageId;
    const stage = getProjectStage(project, stageId);
    if (stage.archivedAt) throw new Error('This presentation is archived, so it can’t be changed.');

    const head = await dbCol.commits.ensureMainHead(
        projectId,
        stageId,
        stage.headCommitId ?? null,
        userEmail,
        stage.headCommitId ? undefined : firstSlideContent()
    );
    if (head.created)
        await logAuditSuccess({
            action: 'MUTABLE_HEAD_ENSURED',
            actorId: userEmail,
            projectId,
            resourceType: 'commit',
            resourceId: head.id,
            changes: {
                source: stage.headCommitId ? 'legacy-head-migration' : 'head-created',
                stageId
            },
            ...withProjectAuditContext(auditContext)
        });
    return head.id;
}

/**
 * A new experiment from a saved version: a named branch in Vizzy and in Git, with the version's
 * slides, recorded as its base, and its pinned code (decision 3). Without a name it is called
 * `from-version-<n>`, numbered on if that name is taken. Main is unchanged.
 */
export async function createBranchHead(
    projectId: string,
    sourceCommitId: string,
    userEmail: string,
    auditContext?: ProjectAuditContext,
    name?: string
): Promise<string> {
    const project = await dbCol.projects.findById(projectId);
    if (!project) throw new Error('Project not found');

    const source = await dbCol.commits.findById(sourceCommitId);
    if (!source) throw new Error('Source commit not found');
    if (source.projectId !== projectId) throw new Error('Commit does not belong to project');
    if (source.isMutableHead || source.isAutoSave)
        throw new Error('Choose a saved version to start an experiment from.');

    // Reopening an old version twice must not strand the author's first draft.
    if (!name) {
        const owned = await collections.workspace.heads
            .find(
                {
                    _id: { $regex: '^' + projectId + ':' },
                    gitHidden: { $ne: true },
                    'origin.by': userEmail,
                    'origin.automatic': true,
                    ...(source.versionId
                        ? { 'origin.baseVersion': source.versionId }
                        : { 'origin.snapshot': source.id })
                },
                { projection: { _id: 1 } }
            )
            .toArray();
        for (const ref of owned) {
            const key = ref._id.slice(25);
            if (await dbCol.versions.latest(projectId, key)) continue;
            const head = (await dbCol.commits.findByProjectStage(projectId, source.stageId)).find(
                (c) => c.isMutableHead && c.workspaceBranch === key
            );
            if (head?.parentId === sourceCommitId) return head.id;
        }
    }
    const { branchWorkspace } = await import('./workspace/branch');
    const { workspaceBranch, headId } = await branchWorkspace(
        source,
        new Set(project.stages.filter((s) => !s.archivedAt).map((s) => s.id)),
        name ?? (await versionExperimentName(projectId, source)),
        userEmail,
        !name
    );
    await logAuditSuccess({
        action: 'BRANCH_HEAD_CREATED',
        actorId: userEmail,
        projectId,
        resourceType: 'commit',
        resourceId: headId,
        changes: {
            sourceCommitId,
            stageId: source.stageId,
            workspaceBranch
        },
        ...withProjectAuditContext(auditContext)
    });
    (await import('./workspace/studioBus')).projectUpdate(projectId, {
        kind: 'branch_changed',
        branch: workspaceBranch
    });
    return headId;
}

/**
 * Existing formats start at the recorded base. A format introduced after the fork starts
 * empty. Never borrow a newer or unsaved main draft just because this is the first open.
 */
export async function openBranchHead(
    projectId: string,
    stageId: string,
    workspaceBranch: string,
    userEmail: string,
    auditContext?: ProjectAuditContext
): Promise<string> {
    const project = await dbCol.projects.findById(projectId);
    if (!project) throw new Error('Project not found');
    const stage = getProjectStage(project, stageId);
    if (stage.archivedAt) throw new Error('This presentation is archived, so it can’t be changed.');
    const commits = await dbCol.commits.findByProjectStage(projectId, stageId, {
        sort: { createdAt: -1 }
    });
    const existing = commits.find((c) => c.isMutableHead && c.workspaceBranch === workspaceBranch);
    const ref = /^[a-f0-9]{32}$/.test(workspaceBranch)
        ? await collections.workspace.heads.findOne(
              { _id: projectId + ':' + workspaceBranch, gitHidden: { $ne: true } },
              { projection: { origin: 1 } }
          )
        : null;
    if (!ref)
        throw new Error('This experiment no longer exists. Reload to see the current experiments.');
    if (ref.origin?.pending)
        throw new Error('Choose the starting slides for this experiment in Versions.');
    if (existing) return existing.id;
    const versionId = ref.origin?.baseVersion;
    const base = versionId ? await dbCol.versions.findById(versionId) : null;
    if (versionId && base?.projectId !== projectId)
        throw new Error('The starting version is missing.');
    const link = base?.snapshots.find((s) => s.stageId === stageId);
    const start = link
        ? commits.find(
              (c) =>
                  c.id === link.commitId &&
                  !c.isMutableHead &&
                  !c.isAutoSave &&
                  c.versionId === versionId
          )
        : null;
    if (link && !start)
        throw new Error('The starting format is missing. Check the version history.');
    const { commit: head, created } = await dbCol.commits.insertBranchWorkingCopy(
        {
            workspaceBranch,
            projectId,
            stageId,
            ...experimentStart(start),
            authorEmail: userEmail,
            message: 'HEAD',

            isAutoSave: false,
            isMutableHead: true
        },
        true
    );
    if (!created) return head.id;
    await logAuditSuccess({
        action: 'BRANCH_HEAD_CREATED',
        actorId: userEmail,
        projectId,
        resourceType: 'commit',
        resourceId: head.id,
        changes: { stageId, workspaceBranch, sourceCommitId: start?.id ?? null },
        ...withProjectAuditContext(auditContext)
    });
    return head.id;
}

/** `from-version-7`, or `from-version-7-2` and on when an experiment already has that name. */
async function versionExperimentName(
    projectId: string,
    version: { id: string; stageId: string; createdAt: number; versionId?: string }
) {
    const saved = await dbCol.commits.findByProjectStage(projectId, version.stageId, {
        projection: { _id: 1, createdAt: 1, isMutableHead: 1, isAutoSave: 1, projectId: 1 }
    });
    const paired = version.versionId ? await dbCol.versions.findById(version.versionId) : null;
    const number =
        paired?.number ??
        (saved.filter((c) => !c.isMutableHead && !c.isAutoSave && c.createdAt <= version.createdAt)
            .length ||
            1);
    const { repository } = await import('./workspace/store');
    const taken = new Set(
        (await repository(collections.workspace, null, projectId).refs()).map((r) =>
            r.name.toLowerCase()
        )
    );
    const name = 'from-version-' + number;
    let next = name;
    for (let n = 2; taken.has(next); n++) next = name + '-' + n;
    return next;
}

export async function getAudits(projectId: string) {
    const project = await dbCol.projects.findById(projectId);
    if (!project) throw new Error('Project not found');

    const audits = await dbCol.audits.findByProject(projectId, { sort: { createdAt: -1 } });
    return audits;
}

export async function getAuditsPage(projectId: string, input: ProjectAuditListInput = {}) {
    const project = await dbCol.projects.findById(projectId);
    if (!project) throw new Error('Project not found');

    return dbCol.audits.queryByProject({
        projectId,
        limit: input.limit,
        cursor: input.cursor ?? null,
        outcomes: input.outcomes,
        actions: input.actions,
        actorIds: input.actorIds,
        resourceTypes: input.resourceTypes,
        reasonCodes: input.reasonCodes,
        operation: input.operation,
        surface: input.surface ?? undefined,
        fromCreatedAt: input.fromCreatedAt,
        toCreatedAt: input.toCreatedAt
    });
}

export async function getProjectCommits(projectId: string, stageId: string) {
    const project = await dbCol.projects.findById(projectId);
    if (!project) throw new Error('Project not found');
    getProjectStage(project, stageId);
    const [sources, commits, releases] = await Promise.all([
        collections.workspace.heads
            .find(
                { _id: { $regex: '^' + projectId + ':[a-f0-9]{32}$' }, refName: { $exists: true } },
                { projection: { refName: 1, gitHidden: 1 } }
            )
            .toArray(),
        dbCol.commits.historySummaries(projectId, stageId),
        collections.workspace.releases
            .find({ project: projectId, stage: stageId }, { projection: { _id: 1, artifact: 1 } })
            .toArray()
    ]);
    const builds = new Map(releases.map((r) => [r._id, r.artifact.slice(0, 12)]));
    const versions = new Map(
        (
            await dbCol.versions.findByIds([
                ...new Set(commits.flatMap((c) => (c.versionId ? [c.versionId] : [])))
            ])
        ).map((v) => [v.id, v])
    );
    const paired = new Map(
        [...versions.values()]
            .filter((v) => v.projectId === projectId)
            .map((v) => [
                v.id,
                {
                    kind: v.kind,
                    git: v.git,
                    source: v.sourceCommit,
                    parents:
                        v.parents?.map((parent) => versions.get(parent)?.number ?? null) ?? null
                }
            ])
    );
    const archived = new Set(
        sources.filter((s) => s.gitHidden).map((s) => s._id.slice(projectId.length + 1))
    );
    const names = new Map(sources.map((row) => [row._id.slice(projectId.length + 1), row.refName]));
    // Flow review 17: people by their display name, never by the start of their address.
    const emails = [...new Set(commits.flatMap((c) => (c.authorEmail ? [c.authorEmail] : [])))];
    const people = emails.length
        ? await collections.users
              .find({ email: { $in: emails } }, { projection: { email: 1, name: 1 } })
              .toArray()
        : [];
    const authors = new Map(people.map((p) => [p.email, p.name?.trim() || undefined]));
    return commits.map((commit) => ({
        ...commit,
        sourceArchived: !!commit.workspaceBranch && archived.has(commit.workspaceBranch),
        sourceName: commit.workspaceBranch ? names.get(commit.workspaceBranch) : undefined,
        authorName: commit.authorEmail ? authors.get(commit.authorEmail) : undefined,
        pinnedBuild: builds.get(commit.id),
        settingsRecorded: commit.versionId
            ? !!versions.get(commit.versionId)?.configuration
            : undefined,
        paired: commit.versionId ? paired.get(commit.versionId) : undefined,
        versionNumber: commit.versionId ? versions.get(commit.versionId)?.number : undefined,
        legacyNumber: commit.versionId
            ? versions
                  .get(commit.versionId)
                  ?.legacyNumbers?.find((n) => n.stageId === commit.stageId)?.number
            : undefined,
        build: commit.versionId ? versions.get(commit.versionId)?.build : undefined,
        code: commit.versionId
            ? versions.has(commit.versionId)
                ? versions.get(commit.versionId)!.sourceCommit !== null
                : undefined
            : undefined
    }));
}

/**
 * Copy a slide's layers within a commit, assigning fresh numericIds to all copied layers.
 */
export async function copySlideInCommit(
    commitId: string,
    sourceSlideId: string,
    newSlideId: string,
    newSlideName: string,
    actorEmail: string,
    auditContext?: ProjectAuditContext,
    historyId?: string
): Promise<void> {
    const { flushPeers, flushLocal } = await import('./yjs/canvasSave');
    if (!(await flushPeers(commitId)) || !(await flushLocal(commitId)))
        throw Error('Couldn’t confirm your latest slide edits are saved. Try again.');
    // Read-modify-write of the whole slides array, so it must serialize against
    // scope saves and other slide mutations on the same commit.
    return runCommitPersistenceTask(commitId, async () => {
        const projectId = await retrySlideCopy(async () => {
            const commit = await dbCol.commits.readCanvasHead(commitId);
            if (!commit?.isMutableHead || !commit.content?.slides)
                throw new Error('This version no longer exists.');

            const slides = commit.content.slides as Array<{
                id: string;
                order: number;
                name?: string;
                layers: Array<Record<string, unknown>>;
            }>;
            const source = slides.find((s) => s.id === sourceSlideId);
            if (!source) throw new Error('Source slide not found');

            if (slides.some((s) => s.id === newSlideId)) throw Error('Slide already exists');
            // All gateways flushed before entering the queue. A cached canvas can
            // lag a newer checkpoint from a peer, especially on a retry.
            const sourceLayers = source.layers ?? [];

            const used = new Set<number>();
            for (const slide of slides) {
                for (const layer of slide.layers ?? []) {
                    if (typeof layer.numericId === 'number') used.add(layer.numericId);
                }
            }
            // Also check all live scopes for the same commit (other slides may have unsaved layers)
            for (const scope of scopedState.values()) {
                if (scope.commitId === commitId) {
                    for (const [numericId] of scope.layers) {
                        used.add(numericId);
                    }
                }
            }

            // Deep-copy layers with new numericIds
            let candidate = 1;
            const allocate = () => {
                while (used.has(candidate)) candidate++;
                if (candidate > 65535)
                    throw Error('This slide has too many layers. Remove some, then try again.');
                return candidate++;
            };
            const copiedLayers = sourceLayers.map((layer) => ({
                ...JSON.parse(JSON.stringify(layer)),
                numericId: allocate()
            }));

            const newSlide = {
                ...source,
                id: newSlideId,
                order: source.order + 0.5,
                name: newSlideName,
                layers: copiedLayers
            };

            const updatedSlides = [...slides, newSlide]
                .sort((a, b) => a.order - b.order)
                .map((s, i) => ({ ...s, order: i }));

            await dbCol.commits.updateSlides(
                commitId,
                updatedSlides as CommitDocument['content']['slides'],
                commit.contentRevision ?? 0,
                undefined,
                undefined,
                undefined,
                recordSlides(
                    commit,
                    updatedSlides as CommitDocument['content']['slides'],
                    actorEmail + '#' + (historyId ?? 'legacy')
                )
            );
            return commit.projectId;
        });

        await logAuditSuccess({
            action: 'COMMIT_SLIDE_COPIED',
            actorId: actorEmail,
            projectId,
            resourceType: 'commit',
            resourceId: commitId,
            changes: {
                sourceSlideId,
                newSlideId,
                newSlideName
            },
            ...withProjectAuditContext(auditContext)
        });
    });
}

/**
 * Delete a slide from a commit document.
 * Returns false if it's the last slide (must keep at least one).
 */
export async function deleteSlideFromCommit(
    commitId: string,
    slideId: string,
    actorEmail: string,
    auditContext?: ProjectAuditContext,
    historyId?: string
): Promise<boolean> {
    const { flushPeers, flushLocal } = await import('./yjs/canvasSave');
    if (!(await flushPeers(commitId)) || !(await flushLocal(commitId)))
        throw Error('Couldn’t confirm your latest slide edits are saved. Try again.');
    // Read-modify-write of the whole slides array, so it must serialize against
    // scope saves and other slide mutations on the same commit.
    return runCommitPersistenceTask(commitId, async () => {
        const commit = await dbCol.commits.readCanvasHead(commitId);
        if (!commit?.content?.slides) throw new Error('This version no longer exists.');

        const slides = commit.content.slides as Array<{
            id: string;
            order: number;
            name?: string;
            layers: unknown[];
        }>;

        if (slides.length <= 1) {
            await logAuditSuccess({
                action: 'COMMIT_SLIDE_DELETE_BLOCKED',
                actorId: actorEmail,
                projectId: commit.projectId,
                resourceType: 'commit',
                resourceId: commitId,
                reasonCode: 'LAST_SLIDE',
                changes: { slideId },
                ...withProjectAuditContext(auditContext)
            });
            return false;
        }

        const updatedSlides = slides
            .filter((s) => s.id !== slideId)
            .sort((a, b) => a.order - b.order)
            .map((s, i) => ({ ...s, order: i }));

        await dbCol.commits.updateSlides(
            commitId,
            updatedSlides as CommitDocument['content']['slides'],
            commit.contentRevision ?? 0,
            undefined,
            commit.checkpoints.filter((c) => c.slideId !== slideId),
            undefined,
            recordSlides(
                commit,
                updatedSlides as CommitDocument['content']['slides'],
                actorEmail + '#' + (historyId ?? 'legacy')
            )
        );

        // Do not retry persistence for an intentionally removed slide.
        for (const scope of scopedState.values()) {
            if (scope.commitId === commitId && scope.slideId === slideId) {
                scope.retired = true;
                scope.dirty = false;
            }
        }
        await logAuditSuccess({
            action: 'COMMIT_SLIDE_DELETED',
            actorId: actorEmail,
            projectId: commit.projectId,
            resourceType: 'commit',
            resourceId: commitId,
            changes: { slideId },
            ...withProjectAuditContext(auditContext)
        });

        return true;
    });
}

export async function revokeUploadTokenForActor(
    token: string,
    actorEmail: string,
    auditContext?: ProjectAuditContext,
    releaseOnly = false
): Promise<void> {
    const tokenData = await uploadOwnerForRevocation(token);
    if (!tokenData) return;

    if (tokenData.userEmail === actorEmail) {
        await revokeUploadToken(token, releaseOnly);
        await logAuditSuccess({
            action: 'UPLOAD_TOKEN_REVOKED',
            actorId: actorEmail,
            projectId: tokenData.projectId,
            resourceType: 'upload_token',
            resourceId: tokenHint(token),
            changes: {
                scope: releaseOnly ? 'link' : 'link_and_transfers',
                revokedBy: 'token_owner'
            },
            ...withProjectAuditContext(auditContext)
        });
        return;
    }

    const project = await getProject(tokenData.projectId);
    if (project) {
        const collaborators = Array.isArray(project.collaborators)
            ? (project.collaborators as Array<{ email?: string; role?: string }>)
            : [];
        const isOwner = collaborators.some(
            (collaborator) => collaborator.email === actorEmail && collaborator.role === 'owner'
        );
        if (isOwner) {
            await revokeUploadToken(token, releaseOnly);
            await logAuditSuccess({
                action: 'UPLOAD_TOKEN_REVOKED',
                actorId: actorEmail,
                projectId: tokenData.projectId,
                resourceType: 'upload_token',
                resourceId: tokenHint(token),
                changes: {
                    scope: releaseOnly ? 'link' : 'link_and_transfers',
                    revokedBy: 'project_owner'
                },
                ...withProjectAuditContext(auditContext)
            });
            return;
        }
    }

    const admin = await collections.users.findOne(
        { email: actorEmail, role: 'admin' },
        { projection: { _id: 1 } }
    );
    if (admin) {
        await revokeUploadToken(token, releaseOnly);
        await logAuditSuccess({
            action: 'UPLOAD_TOKEN_REVOKED',
            actorId: actorEmail,
            projectId: tokenData.projectId,
            resourceType: 'upload_token',
            resourceId: tokenHint(token),
            changes: { scope: releaseOnly ? 'link' : 'link_and_transfers', revokedBy: 'admin' },
            ...withProjectAuditContext(auditContext)
        });
        return;
    }

    throw new Error('You can’t cancel this phone upload code.');
}
