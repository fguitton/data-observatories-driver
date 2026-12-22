import '@tanstack/react-start/server-only';
import type { Binary, ObjectId } from 'mongodb';

import type {
    CollaboratorRole,
    ImageDeepZoomAsset,
    MediaFailure,
    ProjectStage,
    ProjectVisibility,
    SignageScheduleEntry,
    StageLayout
} from './schema';

export type { ProjectStage, StageLayout };

// JSON-compatible value type — safe for TanStack Start server function return values.
export type JsonPrimitive = string | number | boolean | null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

// ── Better Auth managed ───────────────────────────────────────────────────────
// Minimal interfaces covering only the fields accessed by application code.
// Better Auth owns the write path for these two collections.
// Timestamps remain as Date — Better Auth controls the format.

export interface UserDocument {
    /** Historical migration input only. Never a V2 permission. */
    canManageSignage?: boolean | null;
    roleIds?: string[];
    permissionsVersion?: number;
    _id: ObjectId;
    id: string;
    email: string;
    name?: string | null;
    image?: string | null;
    role?: string | null;
    trustedPublisher?: boolean | null;
    lastSeen?: Date | null;
    banned?: boolean | null;
    emailVerified?: boolean | null;
    createdAt: Date;
    updatedAt: Date;
}

export interface SessionDocument {
    _id: ObjectId;
    userId: string;
    token: string;
    expiresAt: Date;
    ipAddress?: string | null;
    userAgent?: string | null;
    createdAt: Date;
    updatedAt: Date;
}

// ── Application collections ───────────────────────────────────────────────────
// All timestamps are epoch milliseconds (number).
// The collection layer normalises legacy string / Date values on read via fromDB().

export interface ProjectDocument {
    workspaceVersion?: 1;
    formatReview?: { schema: 1; formats: string[]; by?: string; at?: number };
    _id: ObjectId;
    id: string;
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
    collaborators: Array<{ email: string; role: CollaboratorRole }>;
    /** Shared palette of recently picked colours, most recent first. */
    recentColours?: string[];
    defaultStageId: string;
    stages: ProjectStage[];
    deletedAt?: number | null;
    deletedBy?: string | null;
    createdBy: string;
    createdAt: number;
    updatedAt: number;
}

export interface CommitDocument {
    sourceNotRecorded?: boolean;
    /** First slide of a format created after this experiment forked. */
    emptyFormatSlide?: string;
    workspaceBranch?: string;
    contentRevision?: number;
    _id: ObjectId;
    id: string;
    projectId: string;
    stageId: string;
    parentId: string | null;
    /** A merge version's second parent: the branch version merged into this one (VER-20). */
    mergeParentId?: string;
    /** The paired version a saved snapshot belongs to (VER-01): its code and build. */
    versionId?: string;
    authorEmail: string | null;
    message: string;
    content: {
        /** Absent on main and early V2 snapshots. */
        slideSchema?: 1 | 2;
        slides: Array<{
            /** The slide's one background (decision 88): a screen program or a built-in style. */
            program?:
                | {
                      kind: 'slide';
                      name: string;
                      cue?: string;
                      restart?: boolean;
                      parameters?: Record<string, string | boolean | number>;
                  }
                | {
                      kind: 'builtin';
                      style: 'solid' | 'waves' | 'particle' | 'i-pattern';
                      backgroundColor: string;
                      atmosphereColor: string;
                      motifColor1: string;
                      motifColor2: string;
                      noiseSeed: number;
                      speedFactor: number;
                  };
            id: string;
            order: number;
            name: string;
            layers: Array<{ [key: string]: JsonValue }>;
        }>;
    };
    isAutoSave: boolean;
    isMutableHead: boolean;
    /**
     * The release number, given the first time this saved version is published: one sequence per
     * format, stored in `releaseSequences` and never reused (decisions 41 and 92).
     */
    releaseNumber?: number;
    createdAt: number;
    updatedAt?: number;
}

/** How a version's code and slides built (VER-12). Only a version that built can be published. */
export type VersionBuild =
    | { status: 'historical' }
    | { status: 'pending' }
    | { status: 'passed' }
    | { status: 'failed'; error: string };

/**
 * One version of a project on one branch (VER-01): the slides of every format and the code, saved
 * together, so one version means both. Each format's slides are a saved snapshot commit, which
 * names this version back in `versionId`. `sourceCommit` is the Git commit the version sits on;
 * `git` says whether this version made that commit (code saved in Studio, a merge) or sits on the
 * commit it found (slides and settings only). Projects with no code have no commit.
 */
export interface VersionDocument {
    /** Allocated once per project. Absent only while upgrading schema 1. */
    number?: number;
    /** Null means earlier history cannot be established from the snapshot links. */
    parents?: string[] | null;
    /** Old, per-format labels retained for people following pre-upgrade history. */
    legacyNumbers?: { stageId: string; number: number }[];
    /** No current settings or operator credentials are inferred for a historical save. */
    configuration?: { version: number; value: import('./workspaceSettings').Settings } | null;
    _id: ObjectId;
    id: string;
    projectId: string;
    /** The workspace branch key; '' is main. */
    branch: string;
    kind: 'save' | 'merge' | 'push' | 'migrated';
    sourceNotRecorded?: boolean;
    git: boolean;
    message: string;
    authorEmail: string | null;
    snapshots: Array<{ stageId: string; commitId: string }>;
    sourceCommit: string | null;
    build: VersionBuild;
    createdAt: number | null;
}

export interface AssetDocument {
    /** Immutable workspace manifest for this upload and its completed renditions. */
    mediaIndex?: { version: string; index: string };
    videoOriginal?: { file: string; bytes: number };
    mediaProcessing?: boolean;
    /** Processing failed for good, and why (AUT-54). Absent while processing or once ready. */
    mediaFailure?: MediaFailure | null;
    mediaProgress?: number;
    /** Folder path in its library (a project or shared media; see mediaFolders.ts). Missing when unfiled. */
    folder?: string;
    /** Video duration in seconds, when supplied by the uploader. */
    duration?: number;
    _id: ObjectId;
    id: string;
    projectId: string;
    name: string;
    url: string;
    size: number;
    mimeType?: string | null;
    blurhash?: string | null;
    previewUrl?: string | null;
    /** New tiled uploads only. Missing means the existing image processing path. */
    deepZoom?: ImageDeepZoomAsset;
    /** Internal queue identity for new tiled uploads; never derived for legacy assets. */
    deepZoomJobId?: string;
    sizes?: number[] | null;
    public?: boolean | null;
    /** Set on auto-generated assets (e.g. web screenshots) to exclude from library listings */
    hidden?: boolean;
    deletedAt?: number | null;
    deletedBy?: string | null;
    createdAt: number;
    createdBy: string;
    updatedAt?: number;
}

export interface WallPreview {
    id: string;
    artifact: string;
    until: number;
}
/** A Gallery presentation a live binding replaced, given back when that binding ends (AUT-47). */
export interface PreviousBinding {
    projectId: string;
    commitId: string;
    slideId: string;
    source: 'gallery';
}
export type RoomCause =
    | 'gallery'
    | 'studio-live'
    | 'signage'
    | 'operator'
    | 'expired'
    | 'preview'
    | 'relaunch'
    | 'restore'
    | 'withdrawal'
    | 'controller';
export type RoomActor = { kind: 'device' | 'person' | 'system'; displayName: string };
export interface RoomSession {
    launchId: string;
    projectId: string;
    commitId: string;
    slideId: string;
    source: 'live' | 'gallery' | 'signage';
    versionId?: string;
    release?: number;
    startedAt: number | null;
    startedBy: RoomActor;
}
export interface RoomTransition {
    v: 1;
    cause: RoomCause;
    actor: RoomActor;
    at: number;
    current: RoomSession | null;
    previous: RoomSession | null;
}
export interface WallDocument {
    /** Additive session metadata. Legacy walls acquire this on their next binding change. */
    room?: RoomTransition | null;
    programPreview?: WallPreview | null;
    /** What a live binding or a try-out replaced, to give back when it ends (AUT-47). */
    previousBinding?: PreviousBinding | null;
    _id: ObjectId;
    id: string;
    wallId: string;
    name: string;
    connectedNodes?: number;
    lastSeen: number;
    boundProjectId?: string | null;
    boundCommitId?: string | null;
    boundSlideId?: string | null;
    boundSource?: 'live' | 'gallery' | 'signage' | null;
    bindingRevision?: number;
    launchId?: string | null;
    bindingTime?: number;
    /**
     * A live binding kept because peer presence stayed unknown past the vacancy retries: when
     * that was first noticed. Cleared when the binding changes or presence is known again.
     */
    presenceUnknownSince?: number | null;
    layoutTemplate?: (StageLayout & { configuredAt: number; configuredBy: string }) | null;
    allowLivePreview?: boolean;
    timingProbe?: { launch: string; until: number; overlay?: boolean; recordingId?: string } | null;
    site?: string | null;
    notes?: string | null;
    createdAt: number;
    updatedAt?: number;
}

export interface SignageSlideEntry {
    id: string;
    projectId: string;
    slideId: string;
    displayDurationMs?: number;
    gapDurationMs?: number;
}

/**
 * What a loop plays (GAL-63): the display size, which decides each project's release, its slides
 * in order, their time and the pause between them; and its schedule, where and when it plays
 * (GAL-64).
 */
export interface SignageLoopContent {
    layout: StageLayout;
    entries: SignageSlideEntry[];
    defaultDisplayDurationMs: number;
    defaultGapDurationMs: number;
    gapMode: 'hold' | 'blank';
    schedule: SignageScheduleEntry[];
}

/** A loop's draft as its owner published it, waiting for an operator to approve it (GAL-63). */
export interface SignageReview {
    id: string;
    content: SignageLoopContent;
    requestedBy: string;
    requestedAt: number;
    /** The version of what played when it was asked: approving it later than that is refused. */
    liveRevision: number;
}

/** Operations declined the owner's published draft, perhaps saying why. */
export interface SignageDecline {
    requestedBy: string;
    declinedBy: string;
    declinedAt: number;
    reason: string | null;
}

export interface SignageSlideshowDocument {
    _id: ObjectId;
    id: string;
    name: string;
    /**
     * What the displays play (size, slides, their time and pause) and where and when: the last
     * draft published, and Operations' schedule changes.
     */
    layout: StageLayout;
    defaultDisplayDurationMs: number;
    defaultGapDurationMs: number;
    gapMode: 'hold' | 'blank';
    entries: SignageSlideEntry[];
    schedule: SignageScheduleEntry[];
    /**
     * The version of what plays and where: the published content and the displays. The planner
     * keeps its place against it (GAL-69); publishing and Operations' settings move it, drafts
     * never do.
     */
    liveRevision: number;
    /** The owner's working copy, which the loop editor saves as they go (`updatedAt`). */
    draft: SignageLoopContent;
    review: SignageReview | null;
    declined: SignageDecline | null;
    /** Off, a loop keeps its schedule but never plays. */
    enabled: boolean;
    createdBy: string;
    collaborators: Array<{ email: string; role: 'viewer' | 'editor' }>;
    deletedAt?: number | null;
    deletedBy?: string | null;
    createdAt: number;
    /** The version of the name, sharing and draft: what the loop editor saves. */
    updatedAt: number;
}

export type DeviceKind = 'wall' | 'gallery' | 'controller';
export type DeviceStatus = 'pending' | 'active' | 'revoked';

export interface DeviceDocument {
    _id: ObjectId;
    id: string;
    publicKey: string;
    kind: DeviceKind;
    status: DeviceStatus;
    assignedWallId?: string | null;
    assignedAt?: number;
    assignedBy?: string;
    createdAt: number;
    updatedAt: number;
    lastSeenAt?: number | null;
    label?: string | null;
    notes?: string | null;
}

export interface YDocDocument {
    _id: ObjectId;
    id: string;
    scope: string;
    data: Binary;
    createdAt: number;
    updatedAt: number;
}

export interface AuthContext {
    guest?: boolean;
    user?: {
        email: string;
        /** Null when the stored role is unknown: no capability (decision 107). */
        role: import('./permissions').AccountRole | null;
        permissions?: import('./permissions').Permission[];
        trustedPublisher?: boolean;
        impersonatedBy?: string;
    };
    device?: {
        id: string;
        kind: 'wall' | 'controller' | 'gallery';
        wallId?: string;
    };
    portal?: {
        /** Runtime only, for batched revocation checks of open sockets. */
        grantId?: string;
        revision?: number;
        expiresAt?: number;
        wallId: string;
    };
}

export interface AuditExecutionContext {
    surface?: 'http' | 'serverfn' | 'ws' | 'yjs' | 'job' | 'system' | 'unknown' | null;
    operation?: string | null;
    method?: string | null;
    path?: string | null;
    requestId?: string | null;
    peerId?: string | null;
    ip?: string | null;
    userAgent?: string | null;
    details?: { [key: string]: JsonValue } | null;
}

export type AuditResourceType =
    | 'project'
    | 'commit'
    | 'asset'
    | 'wall'
    | 'device'
    | 'user'
    | 'upload_token'
    | 'start_route'
    | 'ws_message'
    | 'portal_token'
    | 'bootstrap'
    | 'config'
    | 'smtp'
    | 'scope'
    | 'signage_slideshow'
    | 'unknown';

export interface AuditLogDocument {
    _id: ObjectId;
    id: string;
    projectId: string | null;
    actorId: string | null;
    action: string;
    outcome: 'success' | 'denied' | 'failure' | 'error';
    resourceType?: AuditResourceType | null;
    resourceId?: string | null;
    reasonCode?: string | null;
    changes?: { [key: string]: JsonValue } | null;
    error?: string | null;
    authContext?: AuthContext | null;
    executionContext?: AuditExecutionContext | null;
    buildCommitSha?: string | null;
    createdAt: number;
}
