import '@tanstack/react-start/server-only';
import { randomUUID } from 'node:crypto';

import type { PublicDoc } from '@repo/db/collections';
import type {
    AuthContext,
    SignageLoopContent,
    SignageSlideEntry,
    SignageSlideshowDocument
} from '@repo/db/documents';
import { stageLayoutsEqual, type StageLayout } from '@repo/db/schema';

import { requireDisplayLayout } from '~/lib/displayLayout';
import { canEditSlideshow, canManageSlideshow, managesAllSignage } from '~/lib/signageAccess';
import { STALE_LOOP_MESSAGE } from '~/lib/signageAutosave';
import type { LoopDisplay, LoopOverlap } from '~/lib/signageNotices';
import { sameContent } from '~/lib/signagePublication';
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
        liveRevision: Date.now(),
        draft: {
            layout: input.layout,
            entries: [],
            defaultDisplayDurationMs: input.defaultDisplayDurationMs,
            defaultGapDurationMs: input.defaultGapDurationMs,
            gapMode: input.gapMode
        },
        review: null,
        declined: null,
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

function assertSharing(
    actor: SignageActor,
    current: Slideshow,
    collaborators: Slideshow['collaborators']
): Slideshow['collaborators'] {
    const next = sanitizeCollaborators(collaborators, current.createdBy);
    if (!collaboratorsEqual(current.collaborators, next) && !canManageSlideshow(actor, current)) {
        throw new Error('Only the loop’s owner or Operations can change who it is shared with.');
    }
    return next;
}

/** A later version than `version`, distinct even for two writes in one millisecond. */
const after = (version: number) => Math.max(Date.now(), version + 1);

/** Operations changed what plays since the writer read it. */
export const LIVE_CHANGED_MESSAGE =
    'Operations changed this loop. Reload to see it, then try again.';
/** The request an operator answers was replaced, withdrawn or answered already. */
export const REQUEST_GONE_MESSAGE = 'The owner changed or withdrew this request. Reload to see it.';

async function writeIf(
    id: string,
    expected: Parameters<typeof dbCol.signageSlideshows.writeIf>[1],
    $set: Parameters<typeof dbCol.signageSlideshows.writeIf>[2],
    refusal: string
) {
    let updated;
    try {
        updated = await dbCol.signageSlideshows.writeIf(id, expected, $set);
    } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 11_000) {
            throw new Error('One of these displays already plays another loop.');
        }
        throw error;
    }
    // Changed (or deleted) between the read and this write.
    if (!updated) throw new Error(refusal);
    return updated;
}

/** What a draft or request puts on the displays, with a new version of what plays. */
const playing = (content: SignageLoopContent, liveRevision: number) => ({
    layout: content.layout,
    entries: content.entries,
    defaultDisplayDurationMs: content.defaultDisplayDurationMs,
    defaultGapDurationMs: content.defaultGapDurationMs,
    gapMode: content.gapMode,
    liveRevision: after(liveRevision)
});

/**
 * The owner's loop editor saves as they go (GAL-63): its name, who it is shared with and its
 * draft, against the draft's version only. Nothing here reaches the displays, so the planner keeps
 * its place and an operator's approval in between does not refuse the next save.
 */
export async function saveSignageDraft(
    actor: SignageActor,
    id: string,
    input: {
        name: string;
        draft: SignageLoopContent;
        collaborators: Slideshow['collaborators'];
        /** The version the editor holds; a write from an older copy is refused (GAL-63). */
        expectedUpdatedAt: number;
    }
): Promise<Slideshow> {
    const current = await getSignageSlideshow(actor, id);
    if (!canEditSlideshow(actor, current)) throw new Error('Forbidden');
    if (current.updatedAt !== input.expectedUpdatedAt) throw new Error(STALE_LOOP_MESSAGE);
    const collaborators = assertSharing(actor, current, input.collaborators);
    requireDisplayLayout(input.draft.layout, await listWallLayoutTemplates(), current.draft.layout);
    await assertLayoutWithinConfiguredGrid(input.draft.layout);
    const entries = input.draft.entries;
    if (new Set(entries.map(({ id: entryId }) => entryId)).size !== entries.length) {
        throw new Error('This loop lists the same slide entry twice. Reload and try again.');
    }
    await assertAddedEntryProjectsPermitted(actor, current.draft.entries, entries);
    return writeIf(
        id,
        { updatedAt: input.expectedUpdatedAt },
        {
            name: input.name.trim(),
            draft: input.draft,
            collaborators,
            updatedAt: after(input.expectedUpdatedAt)
        },
        STALE_LOOP_MESSAGE
    );
}

/**
 * Publish the saved draft (GAL-63). Operations, who approve loops, put it on the displays at once.
 * Anyone else's waits for an operator while the displays keep playing the published loop; a draft
 * that matches the published loop withdraws a request.
 */
export async function publishSignageLoop(
    actor: SignageActor,
    id: string,
    expected: { updatedAt: number; liveRevision: number }
): Promise<Slideshow> {
    const current = await getSignageSlideshow(actor, id);
    if (!canEditSlideshow(actor, current)) throw new Error('Forbidden');
    if (current.updatedAt !== expected.updatedAt) throw new Error(STALE_LOOP_MESSAGE);
    if (current.liveRevision !== expected.liveRevision) throw new Error(LIVE_CHANGED_MESSAGE);
    const draft = current.draft;
    if (!draft.entries.length) throw new Error('Add a slide to publish.');
    const approver = managesAllSignage(actor);
    const unchanged = sameContent(draft, current);
    const review =
        approver || unchanged
            ? null
            : {
                  id: randomUUID(),
                  content: draft,
                  requestedBy: actor.email,
                  requestedAt: Date.now()
              };
    const updated = await writeIf(
        id,
        expected,
        {
            ...(approver && !unchanged ? playing(draft, current.liveRevision) : {}),
            review,
            declined: null
        },
        STALE_LOOP_MESSAGE
    );
    if (approver && !unchanged) process.__SIGNAGE_CONFIG_CHANGED__?.(id);
    await logAuditSuccess({
        action: 'SIGNAGE_SLIDESHOW_PUBLISHED',
        actorId: actor.email,
        resourceType: 'signage_slideshow',
        resourceId: id,
        changes: {
            entries: draft.entries.length,
            outcome: approver ? 'playing' : review ? 'waiting' : 'withdrawn'
        }
    });
    return updated;
}

function assertApprover(actor: SignageActor, verb: string) {
    if (!managesAllSignage(actor)) throw new Error(`Only Operations can ${verb} a loop.`);
}

/** An operator approves a published draft: the displays play it from each slide's next turn. */
export async function approveSignageLoop(
    actor: SignageActor,
    input: { id: string; reviewId: string; expectedLiveRevision: number }
): Promise<Slideshow> {
    assertApprover(actor, 'approve');
    const current = await getSignageSlideshow(actor, input.id);
    if (current.review?.id !== input.reviewId) throw new Error(REQUEST_GONE_MESSAGE);
    if (current.liveRevision !== input.expectedLiveRevision) throw new Error(LIVE_CHANGED_MESSAGE);
    const updated = await writeIf(
        input.id,
        { reviewId: input.reviewId, liveRevision: input.expectedLiveRevision },
        { ...playing(current.review.content, current.liveRevision), review: null },
        REQUEST_GONE_MESSAGE
    );
    process.__SIGNAGE_CONFIG_CHANGED__?.(updated.id);
    await logAuditSuccess({
        action: 'SIGNAGE_SLIDESHOW_APPROVED',
        actorId: actor.email,
        resourceType: 'signage_slideshow',
        resourceId: updated.id,
        changes: { entries: updated.entries.length, requestedBy: current.review.requestedBy }
    });
    return updated;
}

/**
 * An operator declines a published draft, perhaps saying why. The displays keep the published
 * loop; the owner keeps the draft, sees the answer and can publish again.
 */
export async function declineSignageLoop(
    actor: SignageActor,
    input: { id: string; reviewId: string; reason?: string }
): Promise<Slideshow> {
    assertApprover(actor, 'decline');
    const current = await getSignageSlideshow(actor, input.id);
    if (current.review?.id !== input.reviewId) throw new Error(REQUEST_GONE_MESSAGE);
    const reason = input.reason?.trim() || null;
    const updated = await writeIf(
        input.id,
        { reviewId: input.reviewId },
        {
            review: null,
            declined: {
                requestedBy: current.review.requestedBy,
                declinedBy: actor.email,
                declinedAt: Date.now(),
                reason
            }
        },
        REQUEST_GONE_MESSAGE
    );
    await logAuditSuccess({
        action: 'SIGNAGE_SLIDESHOW_DECLINED',
        actorId: actor.email,
        resourceType: 'signage_slideshow',
        resourceId: updated.id,
        changes: { requestedBy: current.review.requestedBy, reason }
    });
    return updated;
}

/**
 * Operations' settings for a loop: where and whether it plays (its displays, on or off), against
 * the version of what plays. What it plays, size included, changes only by Publish loop and
 * approval. The name and sharing are the editor's too, so changing them also needs the editor's
 * version.
 */
export async function updateSignageSlideshow(
    actor: SignageActor,
    id: string,
    input: {
        name: string;
        targetWallIds: string[];
        enabled: boolean;
        collaborators: Slideshow['collaborators'];
        expectedUpdatedAt: number;
        expectedLiveRevision: number;
    }
): Promise<Slideshow> {
    const current = await getSignageSlideshow(actor, id);
    if (!canEditSlideshow(actor, current)) throw new Error('Forbidden');
    if (current.liveRevision !== input.expectedLiveRevision) throw new Error(LIVE_CHANGED_MESSAGE);
    const changesTargets =
        current.enabled !== input.enabled ||
        current.targetWallIds.join('\0') !== input.targetWallIds.join('\0');
    if (changesTargets && !managesAllSignage(actor)) {
        throw new Error('Only Operations can choose displays or start and stop a loop.');
    }
    const collaborators = assertSharing(actor, current, input.collaborators);
    const name = input.name.trim();
    const editorFields =
        name !== current.name || !collaboratorsEqual(current.collaborators, collaborators);
    if (editorFields && current.updatedAt !== input.expectedUpdatedAt)
        throw new Error(STALE_LOOP_MESSAGE);
    const targetWallIds = input.enabled
        ? await assertTargetsAvailable(id, input.targetWallIds)
        : Array.from(new Set(input.targetWallIds.map((wallId) => wallId.trim()).filter(Boolean)));
    const updated = await writeIf(
        id,
        {
            liveRevision: input.expectedLiveRevision,
            ...(editorFields ? { updatedAt: input.expectedUpdatedAt } : {})
        },
        {
            targetWallIds,
            enabled: input.enabled,
            liveRevision: after(input.expectedLiveRevision),
            ...(editorFields
                ? { name, collaborators, updatedAt: after(input.expectedUpdatedAt) }
                : {})
        },
        editorFields ? STALE_LOOP_MESSAGE : LIVE_CHANGED_MESSAGE
    );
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

/**
 * The displays a loop is set to play on and the other loops set on the same ones (GAL-65), for
 * the owner's overlap and empty-loop notices. Operations resolves an overlap, not the owner.
 */
export async function listSignageLoopPlacement(
    actor: SignageActor,
    id: string
): Promise<{ displays: LoopDisplay[]; overlaps: LoopOverlap[] }> {
    const loop = await getSignageSlideshow(actor, id);
    if (!loop.targetWallIds.length) return { displays: [], overlaps: [] };
    const [walls, others] = await Promise.all([
        dbCol.walls.find({ wallId: { $in: loop.targetWallIds } }),
        dbCol.signageSlideshows.find(
            { deletedAt: null, targetWallIds: { $in: loop.targetWallIds } },
            { sort: { name: 1 } }
        )
    ]);
    return {
        displays: loop.targetWallIds.map((wallId) => ({
            wallId,
            name: walls.find((wall) => wall.wallId === wallId)?.name || wallId
        })),
        overlaps: others
            .filter((other) => other.id !== loop.id)
            .flatMap((other) =>
                other.targetWallIds
                    .filter((wallId) => loop.targetWallIds.includes(wallId))
                    .map((wallId) => ({ wallId, loopName: other.name }))
            )
    };
}

export async function resolveSignageEntries(
    actor: SignageActor,
    slideshowId: string
): Promise<Record<'live' | 'review' | 'draft', ResolvedSignageEntry[]>> {
    const slideshow = await getSignageSlideshow(actor, slideshowId);
    // Each list against its own display size: what plays, the request and the draft.
    const [live, review, draft] = await Promise.all([
        resolveEntries(slideshow),
        resolveEntries(slideshow.review?.content ?? { layout: slideshow.layout, entries: [] }),
        resolveEntries(slideshow.draft)
    ]);
    return { live, review, draft };
}

function resolveEntries(slideshow: Pick<SignageLoopContent, 'layout' | 'entries'>) {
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
