import '@tanstack/react-start/server-only';
import type { PublicDoc } from '@repo/db/collections';
import type { AuthContext, SignageSlideEntry, SignageSlideshowDocument } from '@repo/db/documents';
import { stageLayoutsEqual, type StageLayout } from '@repo/db/schema';

import { requireDisplayLayout } from '~/lib/displayLayout';
import { canEditSlideshow, canManageSlideshow, managesAllSignage } from '~/lib/signageAccess';
import { STALE_LOOP_MESSAGE } from '~/lib/signageAutosave';
import { logAuditSuccess } from '~/server/audit';
import { collections, dbCol } from '~/server/collections';
import { listWallLayoutTemplates } from '~/server/displayLayouts';
import { getStageLayoutLimits } from '~/server/projects';

type Slideshow = PublicDoc<SignageSlideshowDocument>;
type SignageActor = NonNullable<AuthContext['user']>;

export interface ResolvedSignageEntry {
    entry: SignageSlideEntry;
    valid: boolean;
    reason?: string;
    projectName?: string;
    stageName?: string;
    slideName?: string;
    commitId?: string;
}

function canViewSlideshow(actor: SignageActor, slideshow: Slideshow): boolean {
    if (managesAllSignage(actor)) return true;
    if (slideshow.createdBy === actor.email) return true;
    return slideshow.collaborators.some(({ email }) => email === actor.email);
}

function sanitizeCollaborators(
    collaborators: Slideshow['collaborators'],
    creatorEmail: string
): Slideshow['collaborators'] {
    const creator = creatorEmail.trim().toLowerCase();
    const byEmail = new Map<string, 'viewer' | 'editor'>();
    for (const collaborator of collaborators) {
        const email = collaborator.email.trim().toLowerCase();
        if (!email || email === creator) continue;
        byEmail.set(email, collaborator.role);
    }
    return Array.from(byEmail, ([email, role]) => ({ email, role }));
}

function collaboratorsEqual(
    left: Slideshow['collaborators'],
    right: Slideshow['collaborators']
): boolean {
    if (left.length !== right.length) return false;
    const key = ({ email, role }: { email: string; role: string }) => `${email}\0${role}`;
    const leftKeys = left.map(key).sort();
    const rightKeys = right.map(key).sort();
    return leftKeys.every((entry, index) => entry === rightKeys[index]);
}

function slideReference({ projectId, slideId }: SignageSlideEntry): string {
    return `${projectId}\0${slideId}`;
}

async function assertAddedEntryProjectsPermitted(
    actor: SignageActor,
    currentEntries: SignageSlideEntry[],
    nextEntries: SignageSlideEntry[]
) {
    if (managesAllSignage(actor)) return;
    const alreadyReferenced = new Set(currentEntries.map(slideReference));
    const addedProjectIds = new Set(
        nextEntries
            .filter((entry) => !alreadyReferenced.has(slideReference(entry)))
            .map(({ projectId }) => projectId)
    );
    if (addedProjectIds.size === 0) return;
    const permitted = new Set(
        (await dbCol.projects.findOwnedByUser(actor.email)).map(({ id }) => id)
    );
    const denied = Array.from(addedProjectIds).filter((projectId) => !permitted.has(projectId));
    if (denied.length > 0) {
        throw new Error(`Only slides from projects you own can be added: ${denied.join(', ')}`);
    }
}

async function assertLayoutWithinConfiguredGrid(layout: StageLayout) {
    const limits = await getStageLayoutLimits();
    if (layout.columns > limits.maxColumns || layout.rows > limits.maxRows) {
        throw new Error(`Slideshow grid cannot exceed ${limits.maxColumns}×${limits.maxRows}`);
    }
}

async function assertTargetsAvailable(slideshowId: string | null, wallIds: string[]) {
    await dbCol.signageSlideshows.ensureIndexes();
    const uniqueWallIds = Array.from(new Set(wallIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueWallIds.length !== wallIds.length) {
        throw new Error('Choose at least one display, and each display once.');
    }
    const walls = await Promise.all(
        uniqueWallIds.map((wallId) => dbCol.walls.findByWallId(wallId))
    );
    const missingIndex = walls.findIndex((wall) => !wall);
    if (missingIndex >= 0) throw new Error('One of the chosen displays no longer exists.');

    const active = await dbCol.signageSlideshows.findActive();
    const conflicting = active.find(
        (candidate) =>
            candidate.id !== slideshowId &&
            candidate.targetWallIds.some((wallId) => uniqueWallIds.includes(wallId))
    );
    if (conflicting) {
        const wallId = conflicting.targetWallIds.find((id) => uniqueWallIds.includes(id));
        throw new Error(`One of the chosen displays already plays ${conflicting.name}.`);
    }
    return uniqueWallIds;
}

export async function listSignageSlideshows(actor: SignageActor): Promise<Slideshow[]> {
    return dbCol.signageSlideshows.findAccessible(actor.email, managesAllSignage(actor));
}

export async function getSignageSlideshow(actor: SignageActor, id: string): Promise<Slideshow> {
    const slideshow = await dbCol.signageSlideshows.findById(id);
    if (!slideshow || slideshow.deletedAt) throw new Error('This signage loop no longer exists.');
    if (!canViewSlideshow(actor, slideshow)) throw new Error('Forbidden');
    return slideshow;
}

export async function createSignageSlideshow(
    actor: SignageActor,
    input: {
        name: string;
        layout: StageLayout;
        defaultDisplayDurationMs: number;
        defaultGapDurationMs: number;
        gapMode: 'hold' | 'blank';
        /** Operations may create a loop for its owner (decision 4); everyone else owns what they create. */
        owner?: string;
    }
): Promise<Slideshow> {
    requireDisplayLayout(input.layout, await listWallLayoutTemplates());
    await assertLayoutWithinConfiguredGrid(input.layout);
    const owner = input.owner?.trim().toLowerCase() || actor.email;
    if (owner !== actor.email) {
        if (!managesAllSignage(actor))
            throw new Error('Only Operations can create a loop for someone else');
        if (!(await collections.users.findOne({ email: owner }, { projection: { _id: 1 } })))
            throw new Error(`No account for ${owner}`);
    }
    const slideshow = await dbCol.signageSlideshows.insert({
        name: input.name.trim(),
        layout: input.layout,
        defaultDisplayDurationMs: input.defaultDisplayDurationMs,
        defaultGapDurationMs: input.defaultGapDurationMs,
        gapMode: input.gapMode,
        entries: [],
        targetWallIds: [],
        enabled: false,
        createdBy: owner,
        collaborators: []
    });
    await logAuditSuccess({
        action: 'SIGNAGE_SLIDESHOW_CREATED',
        actorId: actor.email,
        resourceType: 'signage_slideshow',
        resourceId: slideshow.id,
        changes: { name: slideshow.name, layout: slideshow.layout, owner }
    });
    return slideshow;
}

export async function updateSignageSlideshow(
    actor: SignageActor,
    id: string,
    input: {
        name: string;
        layout: StageLayout;
        defaultDisplayDurationMs: number;
        defaultGapDurationMs: number;
        gapMode: 'hold' | 'blank';
        entries: SignageSlideEntry[];
        targetWallIds: string[];
        enabled: boolean;
        collaborators: Slideshow['collaborators'];
        /** The version the editor holds; a write from an older copy is refused (GAL-63). */
        expectedUpdatedAt: number;
    }
): Promise<Slideshow> {
    const current = await getSignageSlideshow(actor, id);
    if (!canEditSlideshow(actor, current)) throw new Error('Forbidden');
    if (current.updatedAt !== input.expectedUpdatedAt) throw new Error(STALE_LOOP_MESSAGE);
    const changesTargets =
        current.enabled !== input.enabled ||
        current.targetWallIds.join('\0') !== input.targetWallIds.join('\0');
    if (changesTargets && !managesAllSignage(actor)) {
        throw new Error('Only Operations can choose displays or start and stop a loop.');
    }
    const nextCollaborators = sanitizeCollaborators(input.collaborators, current.createdBy);
    if (
        !collaboratorsEqual(current.collaborators, nextCollaborators) &&
        !canManageSlideshow(actor, current)
    ) {
        throw new Error('Only the loop’s owner or Operations can change who it is shared with.');
    }
    requireDisplayLayout(input.layout, await listWallLayoutTemplates(), current.layout);
    await assertLayoutWithinConfiguredGrid(input.layout);
    if (new Set(input.entries.map(({ id: entryId }) => entryId)).size !== input.entries.length) {
        throw new Error('This loop lists the same slide entry twice. Reload and try again.');
    }
    await assertAddedEntryProjectsPermitted(actor, current.entries, input.entries);

    const targetWallIds = input.enabled
        ? await assertTargetsAvailable(id, input.targetWallIds)
        : Array.from(new Set(input.targetWallIds.map((wallId) => wallId.trim()).filter(Boolean)));
    let updated;
    try {
        updated = await dbCol.signageSlideshows.updateIfUnchanged(id, input.expectedUpdatedAt, {
            name: input.name.trim(),
            layout: input.layout,
            defaultDisplayDurationMs: input.defaultDisplayDurationMs,
            defaultGapDurationMs: input.defaultGapDurationMs,
            gapMode: input.gapMode,
            entries: input.entries,
            targetWallIds,
            enabled: input.enabled,
            collaborators: nextCollaborators
        });
    } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 11_000) {
            throw new Error('One of these displays already plays another loop.');
        }
        throw error;
    }
    // Changed (or deleted) between the read above and this write.
    if (!updated) throw new Error(STALE_LOOP_MESSAGE);
    process.__SIGNAGE_CONFIG_CHANGED__?.(updated.id);
    await logAuditSuccess({
        action: 'SIGNAGE_SLIDESHOW_UPDATED',
        actorId: actor.email,
        resourceType: 'signage_slideshow',
        resourceId: updated.id,
        changes: {
            enabled: updated.enabled,
            entries: updated.entries.length,
            targetWallIds: updated.targetWallIds
        }
    });
    return updated;
}

export async function deleteSignageSlideshow(actor: SignageActor, id: string): Promise<void> {
    const slideshow = await getSignageSlideshow(actor, id);
    if (!canEditSlideshow(actor, slideshow)) throw new Error('Forbidden');
    if (!canManageSlideshow(actor, slideshow)) {
        throw new Error('Only the loop’s owner or Operations can delete it.');
    }
    if (slideshow.enabled && !managesAllSignage(actor)) {
        throw new Error('Only Operations can stop a loop that is playing.');
    }
    await dbCol.signageSlideshows.update(id, { enabled: false });
    await dbCol.signageSlideshows.softDelete(id, actor.email);
    process.__SIGNAGE_CONFIG_CHANGED__?.(id);
    await logAuditSuccess({
        action: 'SIGNAGE_SLIDESHOW_DELETED',
        actorId: actor.email,
        resourceType: 'signage_slideshow',
        resourceId: id
    });
}

export async function resolveSignageEntries(
    actor: SignageActor,
    slideshowId: string
): Promise<ResolvedSignageEntry[]> {
    const slideshow = await getSignageSlideshow(actor, slideshowId);
    return Promise.all(
        slideshow.entries.map(async (entry): Promise<ResolvedSignageEntry> => {
            const project = await dbCol.projects.findById(entry.projectId);
            if (!project || project.deletedAt)
                return { entry, valid: false, reason: 'Its project was deleted' };
            const stages = project.stages.filter(
                (stage) => !stage.archivedAt && stageLayoutsEqual(stage.layout, slideshow.layout)
            );
            if (stages.length !== 1) {
                return {
                    entry,
                    valid: false,
                    projectName: project.name,
                    reason:
                        stages.length === 0
                            ? 'Its project has no presentation for this loop’s display size'
                            : 'Its project has more than one presentation for this display size'
                };
            }
            const stage = stages[0];
            if (!stage.publishedCommitId) {
                return {
                    entry,
                    valid: false,
                    projectName: project.name,
                    stageName: stage.name,
                    reason: 'Not published yet'
                };
            }
            const commit = await dbCol.commits.findById(stage.publishedCommitId);
            const slide = commit?.content.slides.find(({ id }) => id === entry.slideId);
            if (
                !commit ||
                commit.projectId !== project.id ||
                commit.stageId !== stage.id ||
                !slide
            ) {
                return {
                    entry,
                    valid: false,
                    projectName: project.name,
                    stageName: stage.name,
                    reason: 'No longer in the published release'
                };
            }
            return {
                entry,
                valid: true,
                projectName: project.name,
                stageName: stage.name,
                slideName: slide.name,
                commitId: commit.id
            };
        })
    );
}

export async function listSignageSources(actor: SignageActor, layout: StageLayout) {
    const projects = managesAllSignage(actor)
        ? await dbCol.projects.find({ deletedAt: { $exists: false } }, { sort: { name: 1 } })
        : await dbCol.projects.findOwnedByUser(actor.email);
    const sources = [];
    for (const project of projects) {
        const stages = project.stages.filter(
            (stage) => !stage.archivedAt && stageLayoutsEqual(stage.layout, layout)
        );
        if (stages.length !== 1) continue;
        const stage = stages[0];
        const publishedCommitId = stage.publishedCommitId;
        if (!publishedCommitId) continue;
        const commit = await dbCol.commits.findById(publishedCommitId);
        if (!commit || commit.projectId !== project.id || commit.stageId !== stage.id) continue;
        sources.push({
            projectId: project.id,
            projectName: project.name,
            stageName: stage.name,
            commitId: commit.id,
            slides: commit.content.slides
                .slice()
                .sort((left, right) => left.order - right.order)
                .map(({ id, name, order }) => ({ id, name, order }))
        });
    }
    return sources;
}

/** The requester's gateway restarted or left: its request ended with it. */
export const TAKEOVER_ENDED_MESSAGE = 'This request has ended';

function assertOperator(actor: SignageActor) {
    if (!managesAllSignage(actor))
        throw new Error('Only Operations can answer requests to interrupt a signage loop.');
}

/** Signage takeovers waiting for an operator (GAL-66, OPS-77): the A09 queue. */
export async function listSignageTakeovers(actor: SignageActor) {
    assertOperator(actor);
    return dbCol.walls.listTakeoverRequests(Date.now());
}

/**
 * An operator approves or declines a signage takeover. The request is taken from the queue once,
 * then whichever gateway holds the requester binds or tells them (decision 5).
 */
export async function decideSignageTakeover(
    actor: SignageActor,
    input: { wallId: string; requestId: string; allow: boolean }
) {
    assertOperator(actor);
    const request = await dbCol.walls.closeTakeoverRequest(
        input.wallId,
        input.requestId,
        Date.now()
    );
    if (!request) throw new Error('This request was withdrawn or has expired');
    // The request is off the queue either way; say so when nobody can act on the answer.
    if (!process.__SIGNAGE_TAKEOVER_DECIDED__?.({ ...input, gateway: request.gateway }))
        throw new Error(TAKEOVER_ENDED_MESSAGE);
    await logAuditSuccess({
        action: input.allow ? 'SIGNAGE_TAKEOVER_APPROVED' : 'SIGNAGE_TAKEOVER_DECLINED',
        actorId: actor.email,
        resourceType: 'wall',
        resourceId: input.wallId,
        executionContext: {
            surface: 'http',
            operation: 'decideSignageTakeover',
            details: { requestId: input.requestId, requester: request.requesterEmail }
        }
    });
    return { ok: true };
}
