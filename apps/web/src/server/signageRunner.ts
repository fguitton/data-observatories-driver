import '@tanstack/react-start/server-only';
import { randomUUID } from 'node:crypto';

import { db } from '@repo/db';
import type { PublicDoc } from '@repo/db/collections';
import type { SignageSlideEntry, SignageSlideshowDocument } from '@repo/db/documents';
import { stageLayoutsEqual } from '@repo/db/schema';

import { wallBindingSources } from '~/lib/busState';
import { wallRevisions } from '~/lib/busState.state';
import { nextChange, playingAt, scheduledWalls } from '~/lib/signageSchedule';

import { logAuditSuccess } from './audit';
import {
    galleryPresenters,
    refreshBinding,
    releaseBinding,
    releaseIfVacant
} from './bus/bus.binding';
import { roomPresence, SIGNAGE_RESUME_MS } from './bus/bus.takeover';
import { getCluster } from './cluster/access';
import { dbCol } from './collections';
import { holdProcessSlot } from './processSlot';
import { advance } from './signagePlayback';

type Slideshow = PublicDoc<SignageSlideshowDocument>;
type Address = { projectId: string; commitId: string; slideId: string };

export interface SignageRuntimeStatus {
    /** `unscheduled`: on, but its schedule gives it no display now (GAL-64). */
    state: 'disabled' | 'unscheduled' | 'starting' | 'running' | 'waiting';
    phase: 'display' | 'gap' | null;
    currentEntryId: string | null;
    currentIndex: number | null;
    nextTransitionAt: number | null;
    walls: Array<{
        wallId: string;
        /** Whether the schedule gives this loop the display now (GAL-64). */
        scheduled: boolean;
        suppressed: boolean;
        lastBindError: string | null;
    }>;
}

const owner = randomUUID();
/** Displays some loop's schedule covers now. */
const targets = new Set<string>();
/** Slideshows whose planner lease this runner claimed. */
const planned = new Set<string>();
const liveSince = new Map<string, { revision: number; at: number }>();
let started = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let busy = false;
let again = false;
const pollMs = 2000;

async function resolveEntry(
    slideshow: Slideshow,
    entry: SignageSlideEntry
): Promise<Address | null> {
    const project = await dbCol.projects.findById(entry.projectId);
    if (!project || project.deletedAt) return null;
    const stages = project.stages.filter(
        (stage) => !stage.archivedAt && stageLayoutsEqual(stage.layout, slideshow.layout)
    );
    if (stages.length !== 1) return null;
    const stage = stages[0];
    if (!stage.publishedCommitId) return null;
    const commit = await dbCol.commits.findById(stage.publishedCommitId);
    if (!commit || commit.projectId !== project.id || commit.stageId !== stage.id) return null;
    if (!commit.content.slides.some(({ id }) => id === entry.slideId)) return null;
    return {
        projectId: project.id,
        commitId: commit.id,
        slideId: entry.slideId
    };
}

/** The displays a loop has now: its schedule covers now there, and no earlier time overlaps it. */
const wallsOf = (show: Slideshow, active: readonly Slideshow[], at: number) =>
    scheduledWalls([show]).filter((wallId) => playingAt(active, wallId, at)?.loopId === show.id);

async function plan(show: Slideshow, active: readonly Slideshow[]) {
    const start = performance.now();
    const lease = await dbCol.signageSlideshows.claimPlanner(show.id, owner, 10000);
    if (!lease) return pollMs;
    planned.add(show.id);
    const now = lease.now.getTime();
    // Wake for the next scheduled start or end on any display, whichever loop it is (GAL-64).
    const boundary = (nextChange(active, now) ?? Infinity) - now;
    const walls = wallsOf(show, active, now);
    // Not its time anywhere: the loop keeps its place for when it plays again.
    if (!walls.length) return boundary;
    const playback = await advance(show, lease.playback, now, (entry) => resolveEntry(show, entry));
    const desired = playback.phase === 'gap' && show.gapMode === 'blank' ? null : playback.current;
    // Even on recovery the checkpoint and every visible wall change commit together.
    // Reapplying the same phase also restores a wall after a live override ends.
    const changed = await db.client.withSession((session) =>
        session.withTransaction(
            async () => {
                if (
                    !(await dbCol.signageSlideshows.publishPlanner(
                        show.id,
                        lease,
                        playback,
                        session
                    ))
                )
                    return 0;
                return dbCol.walls.publishSignage(walls, desired, session);
            },
            { writeConcern: { w: 'majority' } }
        )
    );
    if (changed)
        await Promise.all(
            walls.map(async (wallId) => {
                getCluster()?.relay({ kind: 'binding', wallId });
                await refreshBinding(wallId);
            })
        );
    const spent = performance.now() - start;
    return Math.min(playback.deadline.getTime() - now, boundary) - spent;
}

let indexesReady = false;
async function reconcile() {
    if (!indexesReady) {
        await dbCol.signageSlideshows.ensureIndexes();
        indexesReady = true;
    }
    const active = await dbCol.signageSlideshows.findActive();
    const now = Date.now();
    targets.clear();
    for (const wallId of scheduledWalls(active))
        if (playingAt(active, wallId, now)) targets.add(wallId);
    // Nothing scheduled now: the display goes blank (GAL-64). Reap it even if the gateway that
    // changed the schedule died before notification, checking the schedule afresh first.
    const orphaned = await dbCol.walls.find({
        boundSource: 'signage',
        wallId: { $nin: [...targets] }
    });
    for (const wall of orphaned) {
        const loops = await dbCol.signageSlideshows.findEnabledOnWall(wall.wallId);
        if (!playingAt(loops, wall.wallId, Date.now()))
            await releaseBinding(wall.wallId, wall.bindingRevision ?? 0, false, 'signage');
    }
    for (const id of liveSince.keys()) if (!targets.has(id)) liveSince.delete(id);
    for (const id of targets) {
        const source = wallBindingSources.get(id);
        if (source !== 'live' && source !== 'gallery') {
            liveSince.delete(id);
            continue;
        }
        const revision = wallRevisions.get(id);
        if (revision === undefined) continue;
        const seen = liveSince.get(id);
        if (seen?.revision !== revision) liveSince.set(id, { revision, at: Date.now() });
        else if (Date.now() - seen.at <= SIGNAGE_RESUME_MS) continue;
        else if (source === 'live') {
            if (getCluster()?.remotePresence()) releaseIfVacant(id, revision);
        }
        // No Gallery of the display left on any gateway, past the reconnect grace (decision 112).
        else if (roomPresence(id) === false) void releaseDepartedGallery(id, revision);
    }
    const waits = await Promise.all(
        active.map((show) =>
            plan(show, active).catch((error) => {
                console.error('[Signage] Planner failed', show.id, error);
                return pollMs;
            })
        )
    );
    return Math.min(pollMs, ...waits);
}

/**
 * The Gallery presenting on a signage display has gone: its presentation ends and the loop takes
 * the display back, as it does after Studio stops. Activity records it.
 */
async function releaseDepartedGallery(wallId: string, revision: number) {
    try {
        const wall = await dbCol.walls.findByWallId(wallId);
        if (
            wall?.boundSource !== 'gallery' ||
            !(await releaseBinding(wallId, revision, false, 'signage'))
        )
            return;
        galleryPresenters.delete(wallId);
        await logAuditSuccess({
            action: 'SIGNAGE_GALLERY_LEFT',
            actorId: null,
            projectId: wall.boundProjectId ?? null,
            resourceType: 'wall',
            resourceId: wallId,
            changes: { commitId: wall.boundCommitId ?? null }
        });
        void reconcileSignageRuntimes();
    } catch (error) {
        console.error('[Signage] Could not end a departed Gallery’s presentation', wallId, error);
    }
}

export async function reconcileSignageRuntimes() {
    if (busy) {
        again = true;
        return;
    }
    busy = true;
    clearTimeout(timer);
    let wait = pollMs;
    try {
        wait = await reconcile();
    } catch (error) {
        console.error('[Signage] Reconcile failed', error);
    } finally {
        busy = false;
        if (started)
            timer = setTimeout(
                () => void reconcileSignageRuntimes(),
                again ? 1 : Math.max(15, wait)
            );
        again = false;
    }
}

export async function getSignageRuntimeStatus(show: Slideshow): Promise<SignageRuntimeStatus> {
    const planner = show.enabled ? await dbCol.signageSlideshows.readPlanner(show.id) : null;
    const p = planner?.playback?.config === show.liveRevision ? planner.playback : undefined;
    const wallIds = scheduledWalls([show]);
    const [walls, active] = await Promise.all([
        dbCol.walls.find({ wallId: { $in: wallIds } }),
        show.enabled ? dbCol.signageSlideshows.findActive() : []
    ]);
    const now = Date.now();
    const mine = wallIds.filter((wallId) => playingAt(active, wallId, now)?.loopId === show.id);
    return {
        state: !show.enabled
            ? 'disabled'
            : !mine.length
              ? 'unscheduled'
              : !p
                ? 'starting'
                : p.current
                  ? 'running'
                  : 'waiting',
        currentEntryId: p?.current ? p.entryId : null,
        currentIndex: p?.current ? p.index : null,
        phase: p?.phase ?? null,
        nextTransitionAt: p?.deadline.getTime() ?? null,
        walls: wallIds.map((wallId) => {
            const wall = walls.find((w) => w.wallId === wallId);
            return {
                wallId,
                scheduled: mine.includes(wallId),
                suppressed:
                    show.enabled &&
                    (wall?.boundSource === 'live' || wall?.boundSource === 'gallery'),
                lastBindError: wall ? null : 'unknown_wall'
            };
        })
    };
}

/**
 * Run this gateway's signage planner, one per process. A dev server reload replaces the runner
 * from freshly evaluated modules only after the earlier one stopped and handed back its planner
 * leases.
 */
export function startSignageRunner() {
    return holdProcessSlot('__vizzySignageRunner', 'Signage', runSignageRunner).stop;
}

function runSignageRunner() {
    started = true;
    process.__SIGNAGE_CONFIG_CHANGED__ = () => void reconcileSignageRuntimes();
    indexesReady = false;
    void reconcileSignageRuntimes();
    return async () => {
        started = false;
        clearTimeout(timer);
        process.__SIGNAGE_CONFIG_CHANGED__ = undefined;
        while (busy) await new Promise((resolve) => setTimeout(resolve, 25));
        // The next planner, here after a reload or on another gateway, need not wait for expiry.
        await Promise.all(
            [...planned].map((id) =>
                dbCol.signageSlideshows
                    .releasePlanner(id, owner)
                    .catch(() => console.warn('[Signage] Planner lease left to expire', id))
            )
        );
        planned.clear();
    };
}
