import type { RoomActor, RoomCause, RoomSession, RoomTransition, WallDocument } from '../documents';

type Binding = Pick<
    WallDocument,
    'boundProjectId' | 'boundCommitId' | 'boundSlideId' | 'boundSource' | 'room' | 'launchId'
>;

export function roomActor(cause: RoomCause, name?: string | null): RoomActor {
    if (cause === 'gallery' || cause === 'controller')
        return { kind: 'device', displayName: cause === 'gallery' ? 'Gallery' : 'Controller' };
    if (cause === 'studio-live' || cause === 'operator' || cause === 'relaunch')
        return {
            kind: 'person',
            displayName:
                name && !name.includes('@')
                    ? name.trim().slice(0, 80)
                    : cause === 'studio-live'
                      ? 'Studio'
                      : 'Operations'
        };
    return { kind: 'system', displayName: cause === 'signage' ? 'Signage' : 'Vizzy' };
}

export function roomTransition(
    wall: Binding,
    next: Omit<RoomSession, 'startedAt' | 'startedBy'> | null,
    cause: RoomCause,
    name?: string | null,
    at = Date.now()
): RoomTransition {
    const actor = roomActor(cause, name);
    const {
        boundProjectId: projectId,
        boundCommitId: commitId,
        boundSlideId: slideId,
        boundSource: source
    } = wall;
    const recorded = wall.room?.current;
    const previous =
        recorded && recorded.launchId === wall.launchId && recorded.commitId === commitId
            ? recorded
            : projectId && commitId && slideId && source
              ? {
                    projectId,
                    commitId,
                    slideId,
                    source,
                    launchId: wall.launchId ?? commitId,
                    startedAt: null,
                    startedBy: roomActor(source === 'live' ? 'studio-live' : source)
                }
              : null;
    const continuing =
        previous && next?.launchId === previous.launchId && next.commitId === previous.commitId;
    const current =
        next &&
        (continuing
            ? { ...previous, slideId: next.slideId }
            : { ...next, startedAt: at, startedBy: actor });
    return { v: 1, at, actor, cause, current, previous };
}
