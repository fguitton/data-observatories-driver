import '@tanstack/react-start/server-only';
import { randomUUID } from 'node:crypto';

import type { PublicDoc } from '@repo/db/collections';
import type {
    AuthContext,
    SignageLoopContent,
    SignageSlideEntry,
    SignageSlideshowDocument
} from '@repo/db/documents';
import { stageLayoutsEqual, type SignageScheduleEntry, type StageLayout } from '@repo/db/schema';

import { requireDisplayLayout } from '~/lib/displayLayout';
import { canEditSlideshow, canManageSlideshow, managesAllSignage } from '~/lib/signageAccess';
import { STALE_LOOP_MESSAGE } from '~/lib/signageAutosave';
import { sameContent } from '~/lib/signagePublication';
import {
    describeEntry,
    describeOverlap,
    SCHEDULE_TIME_ZONE,
    sameSchedule,
    scheduleOverlaps,
    scheduledWalls
} from '~/lib/signageSchedule';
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

/**
 * A schedule names existing displays, in the installation's time zone, each time once (GAL-64).
 * Times on a display whose size differs from the loop's are allowed, as choosing displays was.
 */
async function assertSchedule(schedule: readonly SignageScheduleEntry[]) {
    if (new Set(schedule.map(({ id }) => id)).size !== schedule.length)
        throw new Error('This schedule lists the same time twice. Reload and try again.');
    if (schedule.some((entry) => entry.timeZone !== SCHEDULE_TIME_ZONE))
        throw new Error(`Times are in ${SCHEDULE_TIME_ZONE} time.`);
    if (schedule.some((entry) => new Set(entry.wallIds).size !== entry.wallIds.length))
        throw new Error('Choose each display once.');
    const wallIds = [...new Set(schedule.flatMap((entry) => entry.wallIds))];
    const walls = await dbCol.walls.find({ wallId: { $in: wallIds } });
    if (walls.length !== wallIds.length)
        throw new Error('One of the chosen displays no longer exists.');
}

/**
 * Times that would play on a display at once with another loop's are refused (GAL-65), so what
 * plays never holds an overlap. Only loops that are on play; starting a loop is checked too.
 */
async function assertNoOverlap(id: string, schedule: readonly SignageScheduleEntry[]) {
    const wallIds = scheduledWalls([{ schedule }]);
    if (!wallIds.length) return;
    const others = await dbCol.signageSlideshows.find({
        enabled: true,
        deletedAt: null,
        'schedule.wallIds': { $in: wallIds }
    });
    const [overlap] = scheduleOverlaps({ id, schedule }, others, Date.now());
    if (!overlap) return;
    const wall = await dbCol.walls.findOne({ wallId: overlap.wallId });
    throw new Error(
        `${overlap.loopName} plays on ${wall?.name || overlap.wallId} at the same time: ${describeOverlap(overlap)}. Choose other times.`
    );
}

/** A schedule in words, display by display, for Activity. */
async function scheduleWords(schedule: readonly SignageScheduleEntry[]) {
    const wallIds = [...new Set(schedule.flatMap((entry) => entry.wallIds))];
    const walls = await dbCol.walls.find({ wallId: { $in: wallIds } });
    const name = (wallId: string) => walls.find((w) => w.wallId === wallId)?.name || wallId;
    return schedule.map(
        (entry) => `${entry.wallIds.map(name).join(', ')}: ${describeEntry(entry)}`
    );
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
        schedule: [],
        liveRevision: Date.now(),
        draft: {
            layout: input.layout,
            entries: [],
            defaultDisplayDurationMs: input.defaultDisplayDurationMs,
            defaultGapDurationMs: input.defaultGapDurationMs,
            gapMode: input.gapMode,
            schedule: []
        },
        review: null,
        declined: null,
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
/** What plays changed after the owner asked: approving would undo that change (GAL-65). */
export const OUT_OF_DATE_MESSAGE = 'Changed since this was asked. Ask again.';

async function writeIf(
    id: string,
    expected: Parameters<typeof dbCol.signageSlideshows.writeIf>[1],
    $set: Parameters<typeof dbCol.signageSlideshows.writeIf>[2],
    refusal: string
) {
    const updated = await dbCol.signageSlideshows.writeIf(id, expected, $set);
    // Changed (or deleted) between the read and this write.
    if (!updated) throw new Error(refusal);
    return updated;
}

/** What a draft or request puts on the displays, where and when, with a new version of what plays. */
const playing = (content: SignageLoopContent, current: Slideshow) => ({
    layout: content.layout,
    entries: content.entries,
    defaultDisplayDurationMs: content.defaultDisplayDurationMs,
    defaultGapDurationMs: content.defaultGapDurationMs,
    gapMode: content.gapMode,
    schedule: content.schedule,
    liveRevision: after(current.liveRevision)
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
    await assertSchedule(input.draft.schedule);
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
    if (!unchanged) await assertNoOverlap(id, draft.schedule);
    const review =
        approver || unchanged
            ? null
            : {
                  id: randomUUID(),
                  content: draft,
                  requestedBy: actor.email,
                  requestedAt: Date.now(),
                  liveRevision: current.liveRevision
              };
    const updated = await writeIf(
        id,
        expected,
        {
            ...(approver && !unchanged ? playing(draft, current) : {}),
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
            schedule: await scheduleWords(draft.schedule),
            outcome: approver ? 'playing' : review ? 'waiting' : 'withdrawn'
        }
    });
    return updated;
}

function assertApprover(actor: SignageActor, verb: string) {
    if (!managesAllSignage(actor)) throw new Error(`Only Operations can ${verb} a loop.`);
}

/**
 * An operator approves a published draft: the displays play it from each slide's next turn. A
 * request made before what plays last changed is out of date, so approving it cannot undo that
 * change; the owner asks again on top of it.
 */
export async function approveSignageLoop(
    actor: SignageActor,
    input: { id: string; reviewId: string; expectedLiveRevision: number }
): Promise<Slideshow> {
    assertApprover(actor, 'approve');
    const current = await getSignageSlideshow(actor, input.id);
    if (current.review?.id !== input.reviewId) throw new Error(REQUEST_GONE_MESSAGE);
    if (current.review.liveRevision !== current.liveRevision) throw new Error(OUT_OF_DATE_MESSAGE);
    if (current.liveRevision !== input.expectedLiveRevision) throw new Error(LIVE_CHANGED_MESSAGE);
    await assertNoOverlap(input.id, current.review.content.schedule);
    const updated = await writeIf(
        input.id,
        { reviewId: input.reviewId, liveRevision: current.review.liveRevision },
        { ...playing(current.review.content, current), review: null },
        REQUEST_GONE_MESSAGE
    );
    process.__SIGNAGE_CONFIG_CHANGED__?.(updated.id);
    await logAuditSuccess({
        action: 'SIGNAGE_SLIDESHOW_APPROVED',
        actorId: actor.email,
        resourceType: 'signage_slideshow',
        resourceId: updated.id,
        changes: {
            entries: updated.entries.length,
            schedule: await scheduleWords(updated.schedule),
            requestedBy: current.review.requestedBy
        }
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
 * Operations' settings for a loop: whether it plays (on or off), against the version of what
 * plays. What it plays, size included, changes only by Publish loop and approval, and where and
 * when by its schedule. The name and sharing are the editor's too, so changing them also needs the
 * editor's version.
 */
export async function updateSignageSlideshow(
    actor: SignageActor,
    id: string,
    input: {
        name: string;
        enabled: boolean;
        collaborators: Slideshow['collaborators'];
        expectedUpdatedAt: number;
        expectedLiveRevision: number;
    }
): Promise<Slideshow> {
    const current = await getSignageSlideshow(actor, id);
    if (!canEditSlideshow(actor, current)) throw new Error('Forbidden');
    if (current.liveRevision !== input.expectedLiveRevision) throw new Error(LIVE_CHANGED_MESSAGE);
    if (current.enabled !== input.enabled && !managesAllSignage(actor)) {
        throw new Error('Only Operations can start and stop a loop.');
    }
    if (input.enabled && !current.enabled) await assertNoOverlap(id, current.schedule);
    const collaborators = assertSharing(actor, current, input.collaborators);
    const name = input.name.trim();
    const editorFields =
        name !== current.name || !collaboratorsEqual(current.collaborators, collaborators);
    if (editorFields && current.updatedAt !== input.expectedUpdatedAt)
        throw new Error(STALE_LOOP_MESSAGE);
    const updated = await writeIf(
        id,
        {
            liveRevision: input.expectedLiveRevision,
            ...(editorFields ? { updatedAt: input.expectedUpdatedAt } : {})
        },
        {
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
        changes: { enabled: updated.enabled, entries: updated.entries.length }
    });
    return updated;
}

/**
 * An operator's schedule for a loop (GAL-64, decision 4): it plays from now. A loop's owner and
 * editors change its schedule in their draft instead, which waits for approval like the rest of
 * it. Where the owner's draft asked for no other times, it follows the new schedule, so publishing
 * later does not undo it. A waiting request is out of date from now on (GAL-65).
 */
export async function saveSignageSchedule(
    actor: SignageActor,
    id: string,
    input: { schedule: SignageScheduleEntry[]; expectedLiveRevision: number }
): Promise<Slideshow> {
    if (!managesAllSignage(actor))
        throw new Error('Only Operations can schedule a loop. Publish the loop to ask them.');
    const current = await getSignageSlideshow(actor, id);
    if (current.liveRevision !== input.expectedLiveRevision) throw new Error(LIVE_CHANGED_MESSAGE);
    await assertSchedule(input.schedule);
    await assertNoOverlap(id, input.schedule);
    const schedule = input.schedule;
    const draft = sameSchedule(current.draft.schedule, current.schedule);
    const updated = await writeIf(
        id,
        {
            liveRevision: input.expectedLiveRevision,
            ...(draft ? { updatedAt: current.updatedAt } : {})
        },
        {
            schedule,
            liveRevision: after(input.expectedLiveRevision),
            ...(draft
                ? { draft: { ...current.draft, schedule }, updatedAt: after(current.updatedAt) }
                : {})
        },
        STALE_LOOP_MESSAGE
    );
    process.__SIGNAGE_CONFIG_CHANGED__?.(updated.id);
    await logAuditSuccess({
        action: 'SIGNAGE_SCHEDULE_UPDATED',
        actorId: actor.email,
        resourceType: 'signage_slideshow',
        resourceId: updated.id,
        changes: { name: updated.name, schedule: await scheduleWords(updated.schedule) }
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
 * What a loop's schedule is planned against (GAL-64, GAL-65): the facility's displays to choose
 * from, and the other loops that are on with their times, for the week view and the overlap
 * notices. Operations see every display's loops. Owners and editors see only the loops and
 * times on the displays their own loops are scheduled on (what plays, as Operations approved);
 * other displays' loops stay hidden.
 */
export interface SignageScheduling {
    walls: Array<{ wallId: string; name: string; layout: StageLayout | null }>;
    loops: Array<{
        id: string;
        name: string;
        enabled: boolean;
        schedule: SignageScheduleEntry[];
    }>;
}

export async function listSignageScheduling(
    actor: SignageActor,
    id: string
): Promise<SignageScheduling> {
    const loop = await getSignageSlideshow(actor, id);
    const visible = managesAllSignage(actor)
        ? null
        : new Set(
              scheduledWalls(
                  (await dbCol.signageSlideshows.findAccessible(actor.email, false)).filter(
                      (mine) => canEditSlideshow(actor, mine)
                  )
              )
          );
    const [walls, others] = await Promise.all([
        dbCol.walls.find({}, { sort: { name: 1 } }),
        dbCol.signageSlideshows.find({ enabled: true, deletedAt: null }, { sort: { name: 1 } })
    ]);
    const shown = (schedule: SignageScheduleEntry[]) =>
        visible
            ? schedule
                  .map((entry) => ({
                      ...entry,
                      wallIds: entry.wallIds.filter((wallId) => visible.has(wallId))
                  }))
                  .filter((entry) => entry.wallIds.length)
            : schedule;
    return {
        walls: walls.map((wall) => ({
            wallId: wall.wallId,
            name: wall.name || wall.wallId,
            layout: wall.layoutTemplate
                ? {
                      columns: wall.layoutTemplate.columns,
                      rows: wall.layoutTemplate.rows,
                      screenWidth: wall.layoutTemplate.screenWidth,
                      screenHeight: wall.layoutTemplate.screenHeight
                  }
                : null
        })),
        loops: others
            .filter((other) => other.id !== loop.id)
            .map(({ id: loopId, name, enabled, schedule }) => ({
                id: loopId,
                name,
                enabled,
                schedule: shown(schedule)
            }))
            .filter((other) => other.schedule.length)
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
