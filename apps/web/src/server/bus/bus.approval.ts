/**
 * One room approval policy for every route to a busy wall (GAL-47, decision 5). It says whether a
 * request binds at once, waits for someone who may give the wall away, or cannot be decided, and
 * why.
 */
export type RoomApproval =
    | { route: 'direct'; reason: 'idle' | 'own' | 'no_gallery' | 'room' }
    | { route: 'approve-in-room' }
    | { route: 'approve-by-operator' }
    /**
     * The room would be asked, but whether a Gallery is there is unknown: a Gallery nobody can
     * reach is not an approver, so nothing binds and nobody waits for it (AUT-45).
     */
    | { route: 'unreachable' };

export interface WallForApproval {
    /** A signage loop targets the wall. */
    signage: boolean;
    /** The source of what the wall shows now, or null when it is idle. */
    holder: 'live' | 'gallery' | 'signage' | null;
    /** The request asks for what the wall already shows, or the requester already holds it. */
    ownedByRequester: boolean;
    /**
     * Whether a Gallery of the wall other than the requester is in the room: connected on any
     * gateway, or gone for less than `GALLERY_RECONNECT_GRACE_MS` (reloading, reconnecting). Null
     * when any gateway's presence is unknown.
     */
    otherGalleries: boolean | null;
}

export function requiresRoomApproval(
    wall: WallForApproval,
    from: 'studio' | 'gallery'
): RoomApproval {
    if (wall.ownedByRequester) return { route: 'direct', reason: 'own' };
    // Signage has nobody in the room to ask: an operator approves, whoever asks (GAL-66, 112).
    if (wall.signage) return { route: 'approve-by-operator' };
    if (from === 'gallery') {
        // The wall's own Gallery is the room. Another Gallery's presentation is still that
        // Gallery's to give away while it is there (flow review #12).
        if (wall.holder === 'gallery') return askTheRoom(wall.otherGalleries, 'room');
        return { route: 'direct', reason: 'room' };
    }
    if (wall.holder === null) return { route: 'direct', reason: 'idle' };
    // Someone else holds the wall: the room gives it away. With no Gallery in the room, past the
    // reconnect grace and on every gateway, there is nobody to ask (GAL-47).
    return askTheRoom(wall.otherGalleries, 'no_gallery');
}

/** The room decides while a Gallery is there; nobody decides while nobody can tell (AUT-45). */
function askTheRoom(
    otherGalleries: boolean | null,
    otherwise: 'room' | 'no_gallery'
): RoomApproval {
    if (otherGalleries === null) return { route: 'unreachable' };
    return otherGalleries ? { route: 'approve-in-room' } : { route: 'direct', reason: otherwise };
}
