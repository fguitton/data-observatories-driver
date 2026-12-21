import { roomTransition } from '@repo/db/collections';
import type { RoomCause, RoomTransition } from '@repo/db/documents';
import type { Peer } from 'crossws';

import {
    allEditors,
    allGalleries,
    bindWall,
    unbindWall,
    EMPTY_HYDRATE,
    broadcastToControllersByWallRaw,
    galleriesByWallId,
    getOrCreateScope,
    getWallHydratePayload,
    hydrateWallNodes,
    internScope,
    notifyControllers,
    peers,
    scopedState,
    seedScopeFromDb,
    sendJSON,
    wallBindings,
    wallBindingSources,
    wallsByWallId
} from '~/lib/busState';
import { previewWalls, wallNavigation } from '~/lib/busState.state';
import {
    controllersByWallId,
    wallRevisions,
    editorsByScope,
    scopeLabel
} from '~/lib/busState.state';
import {
    makeScopeLabel,
    type BindWallFailure,
    type GSMessage,
    type SlideProgram
} from '~/lib/types';
import { logAuditSuccess } from '~/server/audit';
import { getCluster } from '~/server/cluster/access';
import { clusterWallPresence, distinctScreens } from '~/server/cluster/presence';
import { dbCol } from '~/server/collections';
import { galleryTransaction } from '~/server/galleryPresentations';
import { loopPlayingOn } from '~/server/signageDisplays';

import { checkBindTarget } from './bus.bindChecks';

const roomChanges = new Map<string, RoomTransition>();
function bindingInfo(wallId: string) {
    const change = roomChanges.get(wallId);
    return {
        revision: wallRevisions.get(wallId),
        launchId: wallNavigation.get(wallId)?.launchId,
        cause:
            change?.cause ??
            (wallBindingSources.get(wallId) === 'signage' ? ('signage' as const) : undefined),
        actor: change?.actor,
        previous: change?.previous
            ? {
                  projectId: change.previous.projectId,
                  commitId: change.previous.commitId,
                  slideId: change.previous.slideId,
                  source: change.previous.source
              }
            : undefined
    };
}

const wallBindQueues = new Map<string, Promise<unknown>>();

/**
 * How long a live session waits for its editors before it is released: an editor's reload, or a
 * remote editor's presence heartbeat during a gateway change.
 */
export const LIVE_VACANCY_GRACE_MS = 5_000;

/**
 * While a peer's presence is unknown, a vacancy check asks again after 1 s, doubling to at most
 * 30 s. After 10 attempts (a little over 3 minutes) the binding is flagged on Needs attention
 * and checked every 30 s while it lasts, so the flag clears once presence is known.
 */
export const VACANCY_RETRY_LIMIT = 10;
export function vacancyRetryDelay(attempt: number) {
    return Math.min(1_000 * 2 ** attempt, 30_000);
}

export function clusterWallCount(wallId: string) {
    return distinctScreens(clusterWallPresence(wallId).screens).length;
}

export function roomScreens(wallId: string) {
    const { screens, complete } = clusterWallPresence(wallId);
    const positions = new Map<string, { c: number; r: number }>();
    for (const { col, row } of screens) {
        if (Number.isInteger(col) && Number.isInteger(row) && col >= 0 && row >= 0)
            positions.set(col + ':' + row, { c: col, r: row });
    }
    return {
        type: 'wall_screens',
        wallId,
        complete,
        online: [...positions.values()].sort((a, b) => a.r - b.r || a.c - b.c)
    } satisfies GSMessage;
}

export function broadcastWallNodeCountToEditors(wallId: string) {
    const screens = JSON.stringify(roomScreens(wallId));
    for (const target of [controllersByWallId, galleriesByWallId]) {
        for (const entry of target.get(wallId) ?? []) entry.peer.send(screens);
    }
    const payload = JSON.stringify({
        type: 'wall_node_count',
        wallId,
        connectedNodes: clusterWallCount(wallId)
    } satisfies GSMessage);
    for (const entry of allEditors) {
        entry.peer.send(payload);
    }
}

export async function resolveBoundSlideId(
    projectId: string,
    commitId: string,
    requestedSlideId: string
): Promise<string | null> {
    let commit: Awaited<ReturnType<typeof dbCol.commits.findById>> = null;
    try {
        commit = await dbCol.commits.findById(commitId);
    } catch {
        return null;
    }
    if (!commit || String(commit.projectId) !== projectId) return null;
    const slides = (commit.content?.slides as Array<{ id?: string }>) ?? [];
    if (slides.some((s) => s.id === requestedSlideId)) return requestedSlideId;
    return slides[0]?.id ?? null;
}

/** Each slide's id, order, name and its one background (decision 88), for controllers. */
export async function getSlidesMetadata(
    commitId: string
): Promise<Array<{ id: string; order: number; name: string; program?: SlideProgram }>> {
    try {
        const commit = await dbCol.commits.findById(commitId);
        const slides =
            (commit?.content?.slides as Array<{
                id?: string;
                order?: number;
                name?: string;
                program?: SlideProgram;
            }>) ?? [];
        return slides
            .filter(
                (
                    slide
                ): slide is { id: string; order?: number; name?: string; program?: SlideProgram } =>
                    typeof slide?.id === 'string'
            )
            .map((slide, index) => ({
                id: slide.id,
                order: typeof slide.order === 'number' ? slide.order : index,
                name:
                    typeof slide.name === 'string' && slide.name.length > 0
                        ? slide.name
                        : String(index + 1),
                ...(slide.program && { program: slide.program })
            }));
    } catch (error) {
        console.warn(`[WS] Failed to read slides metadata for commit ${commitId}:`, error);
        return [];
    }
}

export async function sendSlidesSnapshotToControllerPeer(peer: Peer, commitId: string) {
    const slides = await getSlidesMetadata(commitId);
    sendJSON(peer, { type: 'slides_updated', commitId, slides });
}

export async function broadcastSlidesSnapshotToControllersByWall(wallId: string, commitId: string) {
    const slides = await getSlidesMetadata(commitId);
    broadcastToControllersByWallRaw(
        wallId,
        JSON.stringify({ type: 'slides_updated', commitId, slides } satisfies GSMessage)
    );
}

export function broadcastWallBindingToEditors(wallId: string) {
    const boundScope = wallBindings.get(wallId);
    const scope = boundScope !== undefined ? scopedState.get(boundScope) : null;
    const boundSource = wallBindingSources.get(wallId);
    const payload = JSON.stringify({
        type: 'wall_binding_status',
        ...bindingInfo(wallId),
        wallId,
        bound: boundScope !== undefined,
        ...(scope
            ? {
                  projectId: scope.projectId,
                  commitId: scope.commitId,
                  slideId: scope.slideId,
                  customRenderUrl: scope.customRenderUrl,
                  boundSource
              }
            : {})
    } satisfies GSMessage);
    for (const entry of allEditors) {
        entry.peer.send(payload);
    }
}

export function broadcastWallBindingToGalleries(wallId: string) {
    const boundScope = wallBindings.get(wallId);
    const scope = boundScope !== undefined ? scopedState.get(boundScope) : null;
    const payload = JSON.stringify({
        type: 'wall_binding_changed',
        ...bindingInfo(wallId),
        wallId,
        bound: boundScope !== undefined,
        ...(scope
            ? { projectId: scope.projectId, commitId: scope.commitId, slideId: scope.slideId }
            : {}),
        source: wallBindingSources.get(wallId)
    } satisfies GSMessage);
    for (const entry of allGalleries) {
        entry.peer.send(payload);
    }
    if (boundScope === undefined) {
        const unboundPayload = JSON.stringify({ type: 'wall_unbound', wallId } satisfies GSMessage);
        for (const entry of allGalleries) {
            entry.peer.send(unboundPayload);
        }
    }
}

export function broadcastProjectsChanged(projectId?: string) {
    getCluster()?.changed(projectId);
    const payload = JSON.stringify({
        type: 'projects_changed',
        ...(projectId ? { projectId } : {})
    } satisfies GSMessage);
    for (const entry of allGalleries) {
        entry.peer.send(payload);
    }
}

export async function sendGalleryStateSnapshot(peer: Peer, wallId?: string) {
    const candidateWallIds = new Set<string>();
    if (wallId) {
        // A Gallery joining is a binding read like any other: from the database, not memory.
        await refreshBinding(wallId);
        candidateWallIds.add(wallId);
    } else {
        for (const remote of getCluster()?.remotePresence() ?? [])
            for (const id of remote.walls.keys()) candidateWallIds.add(id);
        for (const known of wallsByWallId.keys()) candidateWallIds.add(known);
        for (const known of wallBindings.keys()) candidateWallIds.add(known);
    }

    const walls = Array.from(candidateWallIds).map((id) => {
        const boundScope = wallBindings.get(id);
        const scope = boundScope !== undefined ? scopedState.get(boundScope) : null;
        return {
            wallId: id,
            connectedNodes: clusterWallCount(id),
            ...bindingInfo(id),
            bound: boundScope !== undefined,
            ...(scope
                ? {
                      projectId: scope.projectId,
                      commitId: scope.commitId,
                      slideId: scope.slideId,
                      source: wallBindingSources.get(id)
                  }
                : {})
        };
    });

    let publishedProjects: Array<{ projectId: string; publishedCommitId: string | null }> = [];
    let layout:
        | { columns: number; rows: number; screenWidth: number; screenHeight: number }
        | undefined;
    try {
        publishedProjects = await dbCol.projects.findPublishedCommitRefs();
        if (wallId) {
            const wall = await dbCol.walls.findByWallId(wallId);
            if (wall?.layoutTemplate) {
                layout = {
                    columns: wall.layoutTemplate.columns,
                    rows: wall.layoutTemplate.rows,
                    screenWidth: wall.layoutTemplate.screenWidth,
                    screenHeight: wall.layoutTemplate.screenHeight
                };
            }
        }
    } catch (error) {
        console.warn('[WS] gallery_state: failed to read published projects snapshot', error);
    }

    if (wallId) sendJSON(peer, roomScreens(wallId));
    sendJSON(peer, {
        type: 'gallery_state',
        ...(wallId ? { wallId } : {}),
        ...(layout ? { layout } : {}),
        walls,
        publishedProjects
    });
}

export function broadcastGalleryStateSnapshot(wallId: string) {
    // The wall's format is open to every Gallery on it (decisions 12 and 37).
    for (const entry of galleriesByWallId.get(wallId) ?? [])
        void sendGalleryStateSnapshot(entry.peer, wallId);
}

export async function findWallForBind(wallId: string) {
    try {
        return await dbCol.walls.findByWallId(wallId);
    } catch (error) {
        console.warn(`[WS] Failed to read wall ${wallId} for bind authorization:`, error);
        return null;
    }
}

/** Whether a signage loop runs a display now: its schedule covers now there (GAL-64). */
export async function isWallTargetedBySignage(wallId: string): Promise<boolean> {
    return (await loopPlayingOn(wallId)) !== null;
}

export type BindOutcome =
    | { ok: true; resolvedSlideId: string; error?: undefined }
    | { ok: false; error: Exclude<BindWallFailure, 'not_allowed'>; resolvedSlideId?: undefined };

async function performLiveBindNow(
    wallId: string,
    projectId: string,
    commitId: string,
    requestedSlideId: string,
    source: 'live' | 'gallery' = 'live',
    signageLease = false,
    expectedRevision?: number,
    boundByEmail?: string,
    cause: RoomCause = source === 'gallery' ? 'gallery' : 'studio-live',
    actorName?: string | null,
    deviceId?: string
): Promise<BindOutcome> {
    try {
        if (await isWallTargetedBySignage(wallId)) {
            // Only an operator's approval leases a signage wall, to Studio or the Gallery (GAL-66).
            if (!signageLease) return { ok: false, error: 'signage_owned' };
        }
        const [resolvedSlideId, project, commit, wallExists] = await Promise.all([
            resolveBoundSlideId(projectId, commitId, requestedSlideId),
            dbCol.projects.findById(projectId),
            dbCol.commits.findById(commitId),
            dbCol.walls.findOne({ wallId })
        ]);
        if (!wallExists) {
            return { ok: false, error: 'unknown_wall' };
        }
        if (!resolvedSlideId) {
            return { ok: false, error: 'invalid_slide' };
        }
        if (!project || !commit || commit.projectId !== projectId) {
            return { ok: false, error: 'invalid_commit' };
        }
        const target = checkBindTarget(
            project.stages,
            commit.stageId,
            wallExists,
            expectedRevision
        );
        if (target.error) return { ok: false, error: target.error };
        const { stage, revision } = target;

        const scopeId = internScope(projectId, commitId, resolvedSlideId);
        const scope = getOrCreateScope(
            scopeId,
            projectId,
            commitId,
            resolvedSlideId,
            project?.customRenderUrl ?? undefined,
            project?.customRenderCompat,
            project?.customRenderProxy,
            stage.layout,
            stage.id
        );

        if (scope.layers.size === 0) {
            await seedScopeFromDb(scopeId);
        }

        const launchId =
            (cause === 'controller' || source === 'live') &&
            expectedRevision !== undefined &&
            wallExists.boundCommitId === commitId &&
            wallExists.boundSource === source &&
            wallExists.launchId
                ? wallExists.launchId
                : crypto.randomUUID();
        const bindingTime = Date.now();
        // Persist authorization metadata before telling wall clients to request
        // the newly bound project's assets.
        const next = {
            projectId,
            commitId,
            slideId: resolvedSlideId,
            launchId,
            bindingTime,
            boundByEmail,
            source,
            previous: source === 'live' ? replacedBinding(wallExists) : null
        };
        // Navigation may continue on a previous release. A fresh launch has to win the
        // same project write as publication, so a withdrawal cannot miss a racing launch.
        const room = roomTransition(
            wallExists,
            {
                launchId,
                projectId,
                commitId,
                slideId: resolvedSlideId,
                source,
                versionId: commit.versionId,
                release: commit.releaseNumber
            },
            cause,
            actorName,
            bindingTime
        );
        const navigation =
            cause === 'controller' &&
            source === 'gallery' &&
            expectedRevision !== undefined &&
            wallExists.boundSource === 'gallery' &&
            wallExists.boundCommitId === commitId &&
            wallExists.boundProjectId === projectId;
        const changed =
            source === 'gallery' && !navigation
                ? await galleryTransaction(
                      async (session) =>
                          (await dbCol.projects.taskStage(
                              projectId,
                              stage.id,
                              commitId,
                              false,
                              session
                          )) && dbCol.walls.changeBinding(wallId, revision, next, session, room)
                  )
                : await dbCol.walls.changeBinding(wallId, revision, next, undefined, room);
        if (!changed) return { ok: false, error: 'stale_binding' };
        roomChanges.set(wallId, room);
        if (room.current?.launchId !== room.previous?.launchId)
            void logAuditSuccess({
                action: 'WALL_SESSION_STARTED',
                resourceType: 'wall',
                resourceId: wallId,
                actorId: deviceId
                    ? 'device:' + deviceId
                    : boundByEmail
                      ? 'user:' + boundByEmail
                      : 'system:' + cause,
                projectId,
                changes: {
                    cause,
                    launchId,
                    revision: revision + 1,
                    commitId,
                    replaced: room.previous?.launchId ?? null
                }
            });
        previewWalls.delete(wallId);
        if (wallNavigation.get(wallId)?.launchId !== launchId) galleryPresenters.delete(wallId);
        wallNavigation.set(wallId, { launchId, sequence: revision + 1, effectiveAt: bindingTime });
        applyBinding(wallId, revision + 1, scopeId, source);
        if (source === 'live') {
            void import('../workspace/live')
                .then((m) => m.prepareLiveDraft(projectId, commitId))
                .catch(() => console.warn('[Workspace] Could not prepare live draft', projectId));
        }
        getCluster()?.relay({ kind: 'binding', wallId });
        console.log(
            `[WS] Wall ${wallId} bound to scope=${makeScopeLabel(projectId, commitId, resolvedSlideId)}`
        );
        return { ok: true, resolvedSlideId };
    } catch (err) {
        console.error(
            `[WS] bind_wall failed for ${wallId} (${makeScopeLabel(projectId, commitId, requestedSlideId)}):`,
            err
        );
        return { ok: false, error: 'bind_failed' };
    }
}

function installRevision(wallId: string, revision: number) {
    wallRevisions.set(wallId, revision);
    for (const entry of controllersByWallId.get(wallId) ?? []) {
        const grant = entry.meta.authContext?.portal;
        if (grant && grant.revision !== revision) entry.peer.close(1008, 'Wall binding changed');
    }
}

function applyBinding(
    wallId: string,
    revision: number,
    scopeId: number,
    source: 'live' | 'gallery' | 'signage'
) {
    const scope = scopedState.get(scopeId);
    if (!scope) throw Error('Binding scope missing');
    const { projectId, commitId, slideId: resolvedSlideId } = scope;
    installRevision(wallId, revision);
    bindWall(wallId, scopeId, source);

    notifyControllers(
        wallId,
        true,
        projectId,
        commitId,
        resolvedSlideId,
        scopedState.get(scopeId)?.customRenderUrl
    );
    try {
        hydrateWallNodes(wallId);
        broadcastToControllersByWallRaw(wallId, getWallHydratePayload(scopeId, wallId));
        void broadcastSlidesSnapshotToControllersByWall(wallId, commitId);
    } catch (err) {
        console.error(
            `[WS] bind_wall hydrate failed for ${wallId} (${makeScopeLabel(projectId, commitId, resolvedSlideId)}):`,
            err
        );
    }

    broadcastWallBindingToEditors(wallId);
    broadcastWallBindingToGalleries(wallId);
    broadcastWallNodeCountToEditors(wallId);

    if (source !== 'signage') getCluster()?.relay({ kind: 'snapshot_request', wallId, revision });
}

export function refreshWithdrawnWall(wallId: string) {
    getCluster()?.relay({ kind: 'binding', wallId });
    return refreshBinding(wallId);
}

function applyUnbound(wallId: string, revision: number) {
    galleryPresenters.delete(wallId);
    previewWalls.delete(wallId);
    wallNavigation.delete(wallId);
    installRevision(wallId, revision);
    if (!wallBindings.has(wallId)) return;
    unbindWall(wallId);
    hydrateWallNodes(wallId);
    broadcastToControllersByWallRaw(wallId, EMPTY_HYDRATE);
    notifyControllers(wallId, false);
    broadcastWallBindingToEditors(wallId);
    broadcastWallBindingToGalleries(wallId);
    broadcastWallNodeCountToEditors(wallId);
}

// Serialize local hydration with independent gateway writes. Only MongoDB can advance a revision.
async function queueWall<T>(wallId: string, operation: () => Promise<T>) {
    const previous = wallBindQueues.get(wallId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    wallBindQueues.set(wallId, next);
    try {
        return await next;
    } finally {
        if (wallBindQueues.get(wallId) === next) wallBindQueues.delete(wallId);
    }
}

export async function performLiveBind(
    wallId: string,
    projectId: string,
    commitId: string,
    requestedSlideId: string,
    source: 'live' | 'gallery' = 'live',
    signageLease = false,
    expectedRevision?: number,
    boundByEmail?: string,
    cause: RoomCause = source === 'gallery' ? 'gallery' : 'studio-live',
    actorName?: string | null,
    deviceId?: string
): Promise<BindOutcome> {
    return queueWall(wallId, () =>
        performLiveBindNow(
            wallId,
            projectId,
            commitId,
            requestedSlideId,
            source,
            signageLease,
            expectedRevision,
            boundByEmail,
            cause,
            actorName,
            deviceId
        )
    );
}

type StoredWall = NonNullable<Awaited<ReturnType<typeof dbCol.walls.findByWallId>>>;

/**
 * What a live binding replaces, to give back when it ends (AUT-47): a Gallery presentation, or
 * what the live session it continues had replaced. A signage loop resumes by itself.
 */
export function replacedBinding(wall: StoredWall): StoredWall['previousBinding'] {
    if (wall.boundSource === 'live') return wall.previousBinding ?? null;
    if (wall.boundSource !== 'gallery') return null;
    const { boundProjectId: projectId, boundCommitId: commitId, boundSlideId: slideId } = wall;
    return projectId && commitId && slideId
        ? { projectId, commitId, slideId, source: 'gallery' }
        : null;
}

/**
 * The Gallery presentation a live binding gives back when it ends (AUT-47), while its release is
 * still published and has the slide; otherwise null, and the display is cleared.
 */
export async function givenBack(wall: StoredWall) {
    const previous = wall.boundSource === 'live' ? wall.previousBinding : null;
    if (!previous) return null;
    const [project, commit] = await Promise.all([
        dbCol.projects.findById(previous.projectId),
        dbCol.commits.findById(previous.commitId)
    ]);
    const published =
        !!project &&
        !project.deletedAt &&
        project.stages.some((s) => !s.archivedAt && s.publishedCommitId === previous.commitId);
    const slide = commit?.content.slides.findIndex((s) => s.id === previous.slideId) ?? -1;
    if (!published || !commit || slide < 0) return null;
    return {
        ...previous,
        stageId: commit.stageId,
        projectName: project.name,
        releaseNumber: commit.releaseNumber ?? null,
        slideNumber: slide + 1
    };
}

/**
 * End what the wall shows. With `giveBack`, a live binding returns the display to the Gallery
 * presentation it replaced, as a new launch (AUT-47); anything else is cleared.
 */
export async function releaseBinding(
    wallId: string,
    expectedRevision?: number,
    giveBack = false,
    cause: RoomCause = 'operator',
    actorId?: string
) {
    let restored = false;
    const released = await queueWall(wallId, async () => {
        const wall = await dbCol.walls.findByWallId(wallId);
        if (!wall) return false;
        const revision = wall.bindingRevision ?? 0;
        if (expectedRevision !== undefined && expectedRevision !== revision) return false;
        const back = giveBack ? await givenBack(wall) : null;
        const next = back && {
            projectId: back.projectId,
            commitId: back.commitId,
            slideId: back.slideId,
            source: back.source,
            launchId: crypto.randomUUID(),
            bindingTime: Date.now()
        };
        const ended = roomTransition(wall, null, cause);
        let change = ended;
        if (back && next) {
            const returning = roomTransition(
                wall,
                { ...next, release: back.releaseNumber ?? undefined },
                'restore'
            );
            const result = await galleryTransaction(async (session) => {
                const available = await dbCol.projects.taskStage(
                    back.projectId,
                    back.stageId,
                    back.commitId,
                    false,
                    session
                );
                const changed = await dbCol.walls.changeBinding(
                    wallId,
                    revision,
                    available ? next : null,
                    session,
                    available ? returning : ended
                );
                return { changed, available };
            });
            if (!result.changed) return false;
            restored = result.available;
            if (restored) change = returning;
        } else if (!(await dbCol.walls.changeBinding(wallId, revision, null, undefined, ended)))
            return false;
        roomChanges.set(wallId, change);
        if (ended.previous)
            void logAuditSuccess({
                action: 'WALL_SESSION_ENDED',
                resourceType: 'wall',
                resourceId: wallId,
                actorId: actorId ?? 'system:' + cause,
                projectId: ended.previous.projectId,
                changes: {
                    cause,
                    launchId: ended.previous.launchId,
                    revision: revision + 1,
                    restored
                }
            });
        if (!restored) applyUnbound(wallId, revision + 1);

        getCluster()?.relay({ kind: 'binding', wallId });
        return true;
    });
    // The given-back presentation loads like any binding read from the database.
    if (restored) await refreshBinding(wallId);
    return released;
}

// Retain the launch and binding owner while advancing the navigation sequence.
export async function refreshLivePrograms(commitId: string, slides: string[]) {
    const walls = await dbCol.walls.refreshLivePrograms(commitId, slides);
    for (const wallId of walls) getCluster()?.relay({ kind: 'binding', wallId });
    await Promise.all(walls.map((wallId) => refreshBinding(wallId)));
}

export function refreshBinding(wallId: string, minRevision?: number) {
    return queueWall(wallId, async () => {
        const local = wallRevisions.get(wallId) ?? 0;
        if (minRevision !== undefined && minRevision <= local) return;
        const wall = await dbCol.walls.findByWallId(wallId);
        if (!wall) {
            roomChanges.delete(wallId);
            if (local) {
                applyUnbound(wallId, local);
                wallRevisions.delete(wallId);
            }
            return;
        }
        const {
            bindingRevision: revision = 0,
            boundSource: source,
            boundProjectId: projectId,
            boundCommitId: commitId,
            boundSlideId: slideId
        } = wall;
        // The database is the truth. Memory behind it catches up; memory ahead of it (a gateway
        // that outlived its database's history) follows it too, rather than refusing every write.
        if (revision === local && wallRevisions.has(wallId)) return;
        if (wall.room?.v === 1) roomChanges.set(wallId, wall.room);
        else roomChanges.delete(wallId);

        if (!source || !projectId || !commitId || !slideId) {
            applyUnbound(wallId, revision);
            return;
        }
        const [project, commit] = await Promise.all([
            dbCol.projects.findById(projectId),
            dbCol.commits.findById(commitId)
        ]);
        const stage = project?.stages.find((s) => s.id === commit?.stageId);
        if (
            !project ||
            !stage ||
            commit?.projectId !== projectId ||
            !commit.content.slides.some((s) => s.id === slideId)
        ) {
            // Nothing to show, but the revision is still the database's.
            applyUnbound(wallId, revision);
            return;
        }
        const id = internScope(projectId, commitId, slideId);
        const state = getOrCreateScope(
            id,
            projectId,
            commitId,
            slideId,
            project.customRenderUrl ?? undefined,
            project.customRenderCompat,
            project.customRenderProxy,
            stage.layout,
            stage.id
        );
        if (!state.layers.size) await seedScopeFromDb(id);
        // A cached scope may predate the slide metadata revision, including after a missed relay.
        if (source === 'live')
            state.program = commit.content.slides.find((s) => s.id === slideId)?.program;
        if (wall.programPreview) previewWalls.add(wallId);
        else previewWalls.delete(wallId);
        if (wallNavigation.get(wallId)?.launchId !== (wall.launchId ?? commitId))
            galleryPresenters.delete(wallId);
        wallNavigation.set(wallId, {
            launchId: wall.launchId ?? commitId,
            sequence: revision,
            effectiveAt: wall.bindingTime ?? wall.updatedAt ?? Date.now()
        });
        applyBinding(wallId, revision, id, source);
        // A live session whose editors left before this gateway started has no release timer.
        if (source === 'live' && !editorsByScope.get(id)?.size)
            setTimeout(() => releaseIfVacant(wallId, revision), LIVE_VACANCY_GRACE_MS).unref?.();
    });
}

// Never retry a stale End against the next presentation. Slide navigation may
// advance the revision within a launch. The compare-and-swap still guards the write.
export async function releaseWallBinding(
    wallId: string,
    request: {
        liveOnly?: boolean;
        galleryOnly?: boolean;
        giveBack?: boolean;
        expectedRevision?: number;
        launchId?: string;
        cause?: RoomCause;
        actorId?: string;
    } = {}
) {
    await refreshBinding(wallId);
    const revision = wallRevisions.get(wallId);
    const source = wallBindingSources.get(wallId);
    if (
        !source ||
        revision === undefined ||
        (request.liveOnly && source !== 'live') ||
        (request.galleryOnly && source !== 'gallery') ||
        (request.launchId
            ? wallNavigation.get(wallId)?.launchId !== request.launchId
            : request.expectedRevision !== undefined && revision !== request.expectedRevision)
    )
        return false;
    return releaseBinding(wallId, revision, request.giveBack, request.cause, request.actorId);
}

/** Load every binding at startup, so each live session's vacancy is checked again. */
export async function loadWallBindings() {
    const walls = await dbCol.walls.find({ boundSource: { $ne: null } });
    await Promise.all(walls.map((wall) => refreshBinding(wall.wallId)));
}

/** Release a live binding once no editor of its scope remains on any gateway. */
export function releaseIfVacant(wallId: string, revision: number, attempt = 0) {
    if (previewWalls.has(wallId)) return;
    const scopeId = wallBindings.get(wallId);
    if (
        scopeId === undefined ||
        wallRevisions.get(wallId) !== revision ||
        wallBindingSources.get(wallId) !== 'live'
    )
        return;
    // Flagged on Needs attention: once known again, the flag goes, whatever the answer.
    const settle = () => {
        if (attempt >= VACANCY_RETRY_LIMIT)
            void dbCol.walls
                .clearPresenceUnknown(wallId, revision)
                .catch((e) => console.error('[Cluster] Could not clear the held flag', e));
    };
    if (editorsByScope.get(scopeId)?.size) return settle();
    const cluster = getCluster();
    const remote = cluster?.remotePresence();
    // Unknown presence never releases; ask again, backing off, until every peer has reported.
    // Past the retry limit the binding is flagged for an operator and checked every 30 s.
    if (cluster && !remote) {
        if (attempt + 1 === VACANCY_RETRY_LIMIT) {
            console.warn(`[Cluster] Presence stayed unknown; ${wallId} keeps its live binding`);
            void dbCol.walls
                .markPresenceUnknown(wallId, revision, Date.now())
                .catch((e) => console.error('[Cluster] Could not flag the held wall', e));
        }
        setTimeout(
            () => releaseIfVacant(wallId, revision, attempt + 1),
            vacancyRetryDelay(attempt)
        ).unref?.();
        return;
    }
    if (remote?.some((p) => p.editors.includes(scopeLabel(scopeId)))) return settle();
    // Releasing changes the binding, which clears the flag with it. The author has left: the
    // display goes back to what it showed before the live session (AUT-47).
    void releaseBinding(wallId, revision, true, 'expired').catch((e) =>
        console.error('[Cluster] Release failed', e)
    );
}
/** The Gallery connection that started each Gallery presentation on this gateway. */
export const galleryPresenters = new Map<string, string>();

// Portal HTTP and the controller socket share the same binding revision fence.
// Only slide selection inside the currently loaded Gallery presentation is delegated.
export async function navigateBoundSlide(
    wall: string,
    project: string,
    commit: string,
    slide: string,
    revision: number
): Promise<BindOutcome> {
    const scope = scopedState.get(wallBindings.get(wall) ?? -1);
    if (
        !scope ||
        scope.projectId !== project ||
        scope.commitId !== commit ||
        wallRevisions.get(wall) !== revision ||
        wallBindingSources.get(wall) !== 'gallery'
    )
        return { ok: false, error: 'stale_binding' };
    if (!(await getSlidesMetadata(commit)).some((s) => s.id === slide))
        return { ok: false, error: 'invalid_slide' };
    return performLiveBind(
        wall,
        project,
        commit,
        slide,
        'gallery',
        false,
        revision,
        undefined,
        'controller'
    );
}
