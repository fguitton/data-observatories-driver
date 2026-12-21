import {
    ImageDeepZoomAsset,
    StageLayout as StageLayoutSchema,
    type StageLayout
} from '@repo/db/schema';
import {
    LayerPlaybackStateSchema,
    OptionalSizesSchema,
    slideMeta,
    SlideProgramSchema,
    LayerSchema,
    type ScreenProgram,
    type SlideProgram,
    type Layer,
    type LayerPositionState
} from '@repo/db/slide-schema';

import { z } from '~/lib/zod';
export {
    TEXT_FORMAT_VERSION,
    MAP_STYLE_IDS,
    DEFAULT_MAP_STYLE_ID,
    MAP_STYLE_OPTIONS,
    type MapStyleId,
    type LayerPositionState,
    type LayerFilterState,
    migrateLegacyLayer,
    migrateLegacyLayers,
    LayerSchema,
    type Layer,
    ScreenProgramSchema,
    type ScreenProgram,
    BUILT_IN_BACKGROUNDS,
    type BuiltInStyle,
    BuiltInBackgroundSchema,
    type BuiltInBackground,
    SlideProgramSchema,
    type SlideProgram
} from '@repo/db/slide-schema';

type LineLayer = Extract<Layer, { type: 'line' }>;

export function getLinePaths(layer: LineLayer): number[][] {
    return layer.linePaths ?? (layer.line.length === 0 ? [] : [layer.line]);
}

// ── Hello schema (exported separately for handshake-only validation) ─────────

const HelloMessageBaseSchema = z.object({ type: z.literal('hello') });

export const HelloSchema = z.discriminatedUnion('specimen', [
    HelloMessageBaseSchema.extend({
        specimen: z.literal('wall'),
        wallId: z.string(),
        col: z.number(),
        row: z.number(),
        devicePublicKey: z.string().optional()
    }),
    HelloMessageBaseSchema.extend({
        specimen: z.literal('controller'),
        wallId: z.string(),
        devicePublicKey: z.string().optional()
    }),
    HelloMessageBaseSchema.extend({
        specimen: z.literal('editor')
    }),
    HelloMessageBaseSchema.extend({
        specimen: z.literal('gallery'),
        wallId: z.string().optional(),
        devicePublicKey: z.string().optional()
    })
]);

// ── Full message schema (kept for diagnostics fallback & client-side use) ────

/** The screen program a slide runs from the project's code, if its background is one. */
export function screenProgramOf(program: SlideProgram | undefined): ScreenProgram | undefined {
    return program?.kind === 'slide' ? program : undefined;
}
export const slideIntent = z.object({
    names: z.array(z.string()),
    order: z.boolean(),
    bindings: z
        .array(
            z.object({
                id: z.string(),
                before: SlideProgramSchema.nullable(),
                after: SlideProgramSchema.nullable()
            })
        )
        .optional()
});
export type SlideIntent = z.infer<typeof slideIntent>;
/** Why a bind_wall changed nothing (GAL-20, GAL-23). */
export const BindWallFailureSchema = z.enum([
    'not_allowed',
    'signage_owned',
    'unknown_wall',
    'invalid_slide',
    'invalid_commit',
    'invalid_stage',
    'stale_binding',
    'layout_mismatch',
    'bind_failed',
    // A Gallery asked the Gallery presenting on its wall (flow review #12).
    'room_kept',
    'no_answer',
    'replaced',
    // Nobody can tell whether that Gallery is there, so it cannot answer (AUT-45).
    'room_unreachable',
    // An operator answers for a display a signage loop plays on (GAL-66, decision 112).
    'operator_declined',
    'operator_no_answer',
    // The Gallery cancelled its own request.
    'cancelled'
]);
export type BindWallFailure = z.infer<typeof BindWallFailureSchema>;

const roomEvent = {
    revision: z.number().int().nonnegative().optional(),
    launchId: z.string().optional(),
    cause: z
        .enum([
            'gallery',
            'studio-live',
            'signage',
            'operator',
            'expired',
            'preview',
            'relaunch',
            'restore',
            'withdrawal',
            'controller'
        ])
        .optional(),
    actor: z
        .object({ kind: z.enum(['person', 'device', 'system']), displayName: z.string() })
        .optional(),
    previous: z
        .object({
            projectId: z.string(),
            commitId: z.string(),
            slideId: z.string(),
            source: z.enum(['live', 'gallery', 'signage'])
        })
        .optional()
};
export const GSMessageSchema = z.discriminatedUnion('type', [
    z.object({
        type: z.literal('server_hello'),
        commit: z.string(),
        builtAt: z.string()
    }),
    z.discriminatedUnion('specimen', [
        HelloMessageBaseSchema.extend({
            type: z.literal('hello'),
            specimen: z.literal('wall'),
            wallId: z.string(),
            col: z.number(),
            row: z.number(),
            devicePublicKey: z.string().optional()
        }),
        HelloMessageBaseSchema.extend({
            type: z.literal('hello'),
            specimen: z.literal('controller'),
            wallId: z.string(),
            devicePublicKey: z.string().optional()
        }),
        HelloMessageBaseSchema.extend({
            type: z.literal('hello'),
            specimen: z.literal('editor')
        }),
        HelloMessageBaseSchema.extend({
            type: z.literal('hello'),
            specimen: z.literal('gallery'),
            wallId: z.string().optional(),
            devicePublicKey: z.string().optional()
        })
    ]),
    z.object({
        type: z.literal('hello_challenge'),
        nonce: z.string()
    }),
    z.object({
        type: z.literal('hello_auth'),
        proof: z
            .object({
                signature: z.string().optional(),
                portalToken: z.string().optional()
            })
            .refine(
                (proof) =>
                    (typeof proof.signature === 'string' && proof.signature.length > 0) ||
                    (typeof proof.portalToken === 'string' && proof.portalToken.length > 0),
                { message: 'hello_auth.proof requires at least one auth credential' }
            )
    }),
    z.object({
        type: z.literal('hello_authenticated')
    }),
    z.object({
        type: z.literal('auth_denied'),
        reason: z
            .enum(['missing_session', 'device_revoked', 'wall_assignment_mismatch', 'editing_held'])
            .optional()
    }),
    z.object({
        type: z.literal('switch_scope'),
        historyId: z.string().uuid().optional(),
        projectId: z.string(),
        commitId: z.string(),
        slideId: z.string()
    }),
    z.object({
        type: z.literal('hydrate'),
        identities: z.record(z.string(), z.string()).optional(),
        retired: z.array(z.number()).optional(),
        programPreview: z.boolean().optional(),
        navigation: z
            .object({ launchId: z.string(), sequence: z.number(), effectiveAt: z.number() })
            .optional(),
        program: SlideProgramSchema.optional(),
        layers: LayerSchema.array(),
        projectId: z.string().optional(),
        commitId: z.string().optional(),
        slideId: z.string().optional(),
        layout: StageLayoutSchema.optional(),
        customRender: z
            .object({
                url: z.string(),
                compat: z.boolean().default(false),
                proxy: z.boolean().default(false)
            })
            .optional(),
        boundSource: z.enum(['live', 'gallery', 'signage']).optional()
    }),
    z.object({ type: z.literal('rehydrate_please') }),
    z.object({
        type: z.literal('transform_history'),
        target: z.enum(['canvas', 'slides']).optional(),
        direction: z.enum(['undo', 'redo']),
        projectId: z.string(),
        commitId: z.string(),
        slideId: z.string()
    }),
    z.object({
        type: z.literal('transform_history_notice'),
        reason: z.enum(['empty', 'conflict'])
    }),
    z.object({
        type: z.literal('upsert_layer'),
        entityId: z.string().optional(),
        gesture: z.string().uuid().optional(),
        origin: z.string().regex(/^(editor|controller|yjs):[a-z0-9_]+$/),
        layer: LayerSchema,
        /** Set when creating a layer, to correlate the persistence acknowledgement. */
        fields: z.array(z.string().max(128)).max(128).optional(),
        createRequestId: z.string().optional()
    }),
    z.object({
        /**
         * Sent back to the originating editor once a newly created layer has
         * been written to the commit, so a failed write surfaces instead of
         * leaving a layer that looks saved but is not.
         */
        type: z.literal('layer_create_response'),
        entityId: z.string().optional(),
        createRequestId: z.string(),
        numericId: z.number(),
        success: z.boolean(),
        error: z.string().optional()
    }),
    z.object({
        /** Editor → server: remember a colour the user picked. */
        type: z.literal('record_colour'),
        colour: z.string()
    }),
    z.object({
        /**
         * Server → editors: durable project-scoped state. Sent on join and
         * whenever it changes. Carries no ephemeral data — presence and counts
         * have their own messages so they cannot drive persistence.
         */
        type: z.literal('project_context'),
        projectId: z.string(),
        recentColours: z.array(z.string())
    }),
    z.object({
        type: z.literal('delete_layer'),
        entityId: z.string().optional(),
        gesture: z.string().uuid().optional(),
        numericId: z.number(),
        origin: z
            .string()
            .regex(/^(editor|controller|yjs):[a-z0-9_]+$/)
            .optional()
    }),
    z.object({
        type: z.literal('video_play'),
        numericId: z.number(),
        issuedAt: z.number().optional()
    }),
    z.object({
        type: z.literal('video_pause'),
        numericId: z.number(),
        issuedAt: z.number().optional()
    }),
    z.object({
        type: z.literal('video_seek'),
        numericId: z.number(),
        mediaTime: z.number(),
        issuedAt: z.number().optional(),
        playback: LayerPlaybackStateSchema.optional()
    }),
    z.object({
        type: z.literal('video_sync'),
        numericId: z.number(),
        playback: LayerPlaybackStateSchema
    }),
    z.object({
        type: z.literal('processing_progress'),
        numericId: z.number(),
        progress: z.number()
    }),
    z.object({ type: z.literal('clear_stage') }),
    z.object({ type: z.literal('ping') }),
    z.object({ type: z.literal('pong'), t0: z.number(), t1: z.number(), t2: z.number() }),
    z.object({
        type: z.literal('reboot'),
        immediate: z.boolean().optional(),
        /** The Gallery's own wall, for its *Refresh* (decision 94). */
        wallId: z.string().optional()
    }),
    /** Show this screen's number and position until `until` (0 clears it), then answer (OPS-19). */
    z.object({
        type: z.literal('identify'),
        request: z.string(),
        until: z.number(),
        screen: z.number().int().positive(),
        col: z.number().int().nonnegative(),
        row: z.number().int().nonnegative()
    }),
    z.object({ type: z.literal('identify_ack'), request: z.string() }),
    /** Before *Save version*: answered once the server has this socket's earlier edits. */
    z.object({ type: z.literal('confirm_edits'), requestId: z.string().max(64) }),
    z.object({ type: z.literal('edits_confirmed'), requestId: z.string().max(64) }),
    z.object({ type: z.literal('stage_dirty') }),
    z.object({ type: z.literal('leave_scope') }),
    z.object({
        type: z.literal('pointer'),
        // Stage-logical coordinates, so peers at different zoom levels agree.
        x: z.number(),
        y: z.number(),
        // Stamped by the bus on relay; clients never send these.
        peerId: z.string().optional(),
        email: z.string().optional()
    }),
    z.object({
        type: z.literal('bind_wall'),
        expectedRevision: roomEvent.revision,
        requestId: z.string(),
        wallId: z.string(),
        projectId: z.string(),
        commitId: z.string(),
        slideId: z.string()
    }),
    // GAL-20: the outcome of one bind_wall, to its sender only. wall_binding_changed still
    // confirms the binding to everyone.
    z.object({
        type: z.literal('bind_wall_result'),
        requestId: z.string(),
        wallId: z.string(),
        ok: z.boolean(),
        reason: BindWallFailureSchema.optional()
    }),
    z.object({
        type: z.literal('unbind_wall'),
        wallId: z.string(),
        expectedRevision: roomEvent.revision,
        launchId: roomEvent.launchId
    }),
    z.object({
        type: z.literal('wall_binding_status'),
        ...roomEvent,
        wallId: z.string(),
        bound: z.boolean(),
        projectId: z.string().optional(),
        commitId: z.string().optional(),
        slideId: z.string().optional(),
        customRenderUrl: z.string().nullish(),
        boundSource: z.enum(['live', 'gallery', 'signage']).optional()
    }),
    z.object({
        type: z.literal('wall_screens'),
        wallId: z.string(),
        complete: z.boolean(),
        online: z.array(
            z.object({ c: z.number().int().nonnegative(), r: z.number().int().nonnegative() })
        )
    }),
    z.object({
        type: z.literal('wall_node_count'),
        wallId: z.string(),
        connectedNodes: z.number()
    }),
    z.object({ type: z.literal('seed_scope'), layers: LayerSchema.array() }),
    z.object({
        type: z.literal('slide_update_response'),
        requestId: z.string(),
        success: z.boolean()
    }),
    z.object({
        type: z.literal('update_slides'),
        intent: slideIntent.optional(),
        requestId: z.string().optional(),
        createSlideId: z.string().optional(),
        createSlideIds: z.array(z.string()).optional(),
        commitId: z.string(),
        slides: z.array(slideMeta)
    }),
    z.object({
        type: z.literal('slides_updated'),
        revision: z.number().optional(),
        commitId: z.string(),
        slides: z.array(slideMeta)
    }),
    z.object({
        type: z.literal('asset_added'),
        projectId: z.string(),
        asset: z.object({
            id: z.string(),
            name: z.string(),
            url: z.string(),
            size: z.number(),
            mimeType: z.string().optional(),
            blurhash: z.string().optional(),
            previewUrl: z.string().optional(),
            deepZoom: ImageDeepZoomAsset.optional(),
            sizes: OptionalSizesSchema,
            createdAt: z.string(),
            createdBy: z.string()
        })
    }),
    z.object({
        type: z.literal('gallery_state'),
        wallId: z.string().optional(),
        layout: StageLayoutSchema.optional(),
        walls: z.array(
            z.object({
                wallId: z.string(),
                ...roomEvent,
                connectedNodes: z.number(),
                bound: z.boolean(),
                projectId: z.string().optional(),
                commitId: z.string().optional(),
                slideId: z.string().optional(),
                source: z.enum(['live', 'gallery', 'signage']).optional()
            })
        ),
        publishedProjects: z.array(
            z.object({
                projectId: z.string(),
                publishedCommitId: z.string().nullable().optional()
            })
        )
    }),
    z.object({
        type: z.literal('request_bind_wall'),
        requestId: z.string(),
        wallId: z.string(),
        projectId: z.string(),
        commitId: z.string(),
        slideId: z.string(),
        /** The author confirmed taking a signage display over (AUT-46). */
        confirmTakeover: z.boolean().optional()
    }),
    z.object({
        /**
         * A signage loop holds the display: the author confirms before an operator is asked
         * (AUT-46). Nothing was asked yet; `request_bind_wall` with `confirmTakeover` asks.
         */
        type: z.literal('bind_takeover_confirm'),
        requestId: z.string(),
        wallId: z.string(),
        loopName: z.string().optional(),
        /** How long the operator has to answer. */
        waitMs: z.number().int().nonnegative(),
        /** How soon the loop plays again after the author stops. */
        resumeMs: z.number().int().nonnegative()
    }),
    z.object({
        type: z.literal('bind_override_requested'),
        requestId: z.string(),
        wallId: z.string(),
        projectId: z.string(),
        commitId: z.string(),
        slideId: z.string(),
        /** Time left on the request when sent; the device counts down from its arrival (GAL-45). */
        remainingMs: z.number().int().nonnegative(),
        /** What would replace the presentation: Studio's live draft or another Gallery's choice. */
        source: z.enum(['live', 'gallery']),
        requesterName: z.string().min(1).optional(),
        /** The presentation restarts at slide 1 on its newer release (GAL-60). */
        relaunch: z
            .object({ from: z.number().int().nullable(), to: z.number().int().nullable() })
            .optional()
    }),
    z.object({
        type: z.literal('bind_override_pending'),
        requestId: z.string(),
        wallId: z.string(),
        /** Time left on the request when sent; counted down from its arrival. */
        remainingMs: z.number().int().nonnegative(),
        /** The room's Galleries (20 s), or an operator for a signage wall (30 minutes). */
        approver: z.enum(['room', 'operator']),
        /** The signage loop a takeover interrupts. */
        loopName: z.string().optional()
    }),
    z.object({
        type: z.literal('withdraw_bind_request'),
        requestId: z.string(),
        wallId: z.string()
    }),
    z.object({
        /** Studio still waits for this request after reconnecting, perhaps to another gateway. */
        type: z.literal('resume_bind_request'),
        requestId: z.string(),
        wallId: z.string()
    }),
    z.object({
        type: z.literal('bind_override_decision'),
        requestId: z.string(),
        wallId: z.string(),
        allow: z.boolean()
    }),
    z.object({
        type: z.literal('bind_override_result'),
        requestId: z.string(),
        wallId: z.string(),
        allow: z.boolean(),
        reason: z
            .enum([
                'approved',
                'denied',
                'timeout',
                'withdrawn',
                'not_required',
                'no_gallery',
                'room_unreachable',
                'invalid',
                'unknown_wall'
            ])
            .optional()
    }),
    z.object({
        type: z.literal('wall_binding_changed'),
        ...roomEvent,
        wallId: z.string(),
        bound: z.boolean(),
        projectId: z.string().optional(),
        commitId: z.string().optional(),
        slideId: z.string().optional(),
        source: z.enum(['live', 'gallery', 'signage']).optional()
    }),
    z.object({
        type: z.literal('wall_unbound'),
        wallId: z.string()
    }),
    z.object({
        type: z.literal('projects_changed'),
        projectId: z.string().optional()
    }),
    z.object({
        type: z.literal('device_enrollment'),
        id: z.string()
    })
]);

export type GSMessage = z.infer<typeof GSMessageSchema>;

// ── Client-side extended layer types ─────────────────────────────────────────

export type LayerWithWallComponentState = Layer & { el?: HTMLElement; visible?: boolean };

export type LayerWithWallEngineState = LayerWithWallComponentState & {
    startPos: LayerPositionState;
    targetPos: LayerPositionState;
    animStartTime: number;
    animDuration: number;
};

export type LayerWithEditorState = Layer & {
    progress?: number;
    mediaProgress?: number;
    isUploading?: boolean;
};

// ── Scope utilities ──────────────────────────────────────────────────────────

/** Human-readable scope label for logging and client display */
export function makeScopeLabel(projectId: string, commitId: string, slideId: string): string {
    return `e:${projectId}:${commitId}:${slideId}`;
}

export interface ScopeState {
    program?: SlideProgram;
    retired?: boolean;
    layers: Map<number, Layer>;
    projectId: string;
    commitId: string;
    slideId: string;
    stageId?: string;
    layout: StageLayout;
    dirty: boolean;
    /**
     * Incremented on every mutation. A persist records the revision it covers so
     * an edit landing mid-write is not mistakenly marked as saved.
     */
    mutationRevision?: number;
    /** Cached JSON payload for hydrate messages. Invalidated on any layer mutation. */
    hydrateCache: string | null;
    /** Optional custom render URL from the project configuration. */
    customRenderUrl?: string;
    /** Whether the custom render URL should be displayed in compatibility mode. */
    customRenderCompat?: boolean;
    /** Whether custom render should be loaded via the built-in proxy. */
    customRenderProxy?: boolean;
}

export interface Slide {
    program?: SlideProgram;
    id: string;
    order: number;
    name: string;
}
