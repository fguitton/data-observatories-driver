// Shared by offline migration and real-time hydration. Keep parsing free of application state.
import { z } from 'zod';

import { ImageDeepZoomLayer } from './schema';

const point = z.object({
    at: z.number().int().min(0).max(3600000),
    dx: z.number().min(-100000).max(100000),
    dy: z.number().min(-100000).max(100000),
    turn: z.number().min(-3600).max(3600),
    opacity: z.number().min(0).max(1)
});
export const motionSchema = z.object({
    easing: z.enum(['linear', 'smooth']),
    repeat: z.boolean(),
    frames: z
        .array(point)
        .min(2)
        .max(32)
        .refine(
            (frames) =>
                frames[0]?.at === 0 && frames.every((f, i) => i === 0 || f.at > frames[i - 1].at)
        )
});
export type Motion = z.infer<typeof motionSchema>;
/**
 * Version stamped on a text layer whose `textState` is written alongside
 * `textHtml`. A layer without `textFormat` predates structured state and is
 * readable only through its HTML. Bump when the serialized shape changes.
 */
export const TEXT_FORMAT_VERSION = 1;

// ── Layer schemas ────────────────────────────────────────────────────────────

export const MAP_STYLE_IDS = [
    'protomaps-light',
    'protomaps-dark',
    'protomaps-darkvizgray',
    'protomaps-darkvizwhite'
] as const;

export const DEFAULT_MAP_STYLE_ID = 'protomaps-light';

export const MAP_STYLE_OPTIONS = [
    { value: 'protomaps-light', label: 'Light' },
    { value: 'protomaps-dark', label: 'Dark' },
    { value: 'protomaps-darkvizgray', label: 'Dark Gray' },
    { value: 'protomaps-darkvizwhite', label: 'Dark White' }
] satisfies Array<{ value: MapStyleId; label: string }>;

export type MapStyleId = (typeof MAP_STYLE_IDS)[number];

const LayerPositionStateSchema = z.object({
    cx: z.number(),
    cy: z.number(),
    width: z.number(),
    height: z.number(),
    rotation: z.number(),
    scaleX: z.number(),
    scaleY: z.number()
});

export type LayerPositionState = z.infer<typeof LayerPositionStateSchema>;

const LayerFilterStateSchema = z.object({
    enabled: z.boolean().default(false),
    grayscale: z.boolean().default(false),
    invert: z.boolean().default(false),
    brightness: z.number().default(100),
    contrast: z.number().default(100),
    hueRotate: z.number().default(0),
    saturation: z.number().default(100),
    blur: z.number().default(0)
});

export type LayerFilterState = z.infer<typeof LayerFilterStateSchema>;

const LayerConfigStateSchema = z
    .object({
        zIndex: z.number(),
        visible: z.boolean().default(true),
        locked: z.boolean().optional(),
        /** A name people gave the layer (decision 89); otherwise it is named from its content. */
        label: z.string().trim().min(1).max(80).optional(),
        timedImage: z.boolean().optional(),
        motion: motionSchema.optional(),
        filters: LayerFilterStateSchema.optional()
    })
    .extend(LayerPositionStateSchema.shape);

export const LayerPlaybackStateSchema = z.object({
    status: z.enum(['playing', 'paused']),
    anchorMediaTime: z.number(),
    anchorServerTime: z.number()
});

const LayerBaseSchema = z.object({ numericId: z.number(), config: LayerConfigStateSchema });

const MediaLayerBaseSchema = LayerBaseSchema.extend({
    name: z.string().optional()
});

// Legacy commits may store variant metadata in inconsistent shapes.
// Normalize any non-array or non-numeric values to undefined.
export const OptionalSizesSchema = z
    .preprocess((value) => {
        if (!Array.isArray(value)) return undefined;
        const numericSizes = value.filter((size): size is number => typeof size === 'number');
        return numericSizes.length > 0 ? numericSizes : undefined;
    }, z.array(z.number()))
    .optional();

/** Normalize old layer records before validating hydrate and seed messages. */
export const migrateLegacyLayer = (layer: unknown): unknown => {
    if (!layer || typeof layer !== 'object') return layer;
    const candidate = layer as Record<string, unknown>;
    if (candidate.type === 'video') {
        // Older direct canvas uploads omitted these fields. A single invalid
        // video otherwise makes the whole slide's hydrate message unreadable.
        const validPlayback = LayerPlaybackStateSchema.safeParse(candidate.playback).success;
        if (
            typeof candidate.loop === 'boolean' &&
            typeof candidate.duration === 'number' &&
            Number.isFinite(candidate.duration) &&
            typeof candidate.rvfcActive === 'boolean' &&
            validPlayback
        ) {
            return layer;
        }
        return {
            ...candidate,
            loop: typeof candidate.loop === 'boolean' ? candidate.loop : true,
            duration:
                typeof candidate.duration === 'number' && Number.isFinite(candidate.duration)
                    ? candidate.duration
                    : 0,
            rvfcActive: typeof candidate.rvfcActive === 'boolean' ? candidate.rvfcActive : false,
            playback: validPlayback
                ? candidate.playback
                : {
                      status: 'paused',
                      anchorMediaTime: 0,
                      anchorServerTime: 0
                  }
        };
    }
    if (candidate.type !== 'shape' || candidate.shape !== 'circle') return layer;

    const config = (candidate.config ?? {}) as Record<string, unknown>;
    const width = typeof config.width === 'number' ? config.width : 0;
    const height = typeof config.height === 'number' ? config.height : 0;

    // Only the name and the centre move. Every other field — fill, strokeColor,
    // strokeDash, strokeWidth, and the rest of config — carries over untouched.
    return {
        ...candidate,
        shape: 'oval',
        config: {
            ...config,
            cx: typeof config.cx === 'number' ? config.cx - width / 2 : config.cx,
            cy: typeof config.cy === 'number' ? config.cy - height / 2 : config.cy
        }
    };
};

export const migrateLegacyLayers = <T>(layers: T[]): T[] =>
    layers.map((layer) => migrateLegacyLayer(layer) as T);

const ProgramValuesSchema = z
    .record(
        z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/),
        z.union([z.string().max(4096), z.number().finite(), z.boolean()])
    )
    .refine((v) => Object.keys(v).length <= 64)
    .optional();
const LayerVariantSchema = z.discriminatedUnion('type', [
    z
        .object({
            type: z.literal('video'),
            url: z.string(),
            stillImage: z.string().optional(),
            loop: z.boolean(),
            duration: z.number(),
            rvfcActive: z.boolean(),
            blurhash: z.string().optional(),
            playback: LayerPlaybackStateSchema
        })
        .extend(MediaLayerBaseSchema.shape),
    z
        .object({
            type: z.literal('image'),
            url: z.string(),
            blurhash: z.string().optional(),
            deepZoom: ImageDeepZoomLayer.optional()
        })
        .extend(MediaLayerBaseSchema.shape),
    z
        .object({
            type: z.literal('text'),
            /** Derived render artifact. Consumed by the canvas, wall and viewers. */
            textHtml: z.string(),
            /** Serialized Lexical editor state. Canonical when present. */
            textState: z.string().optional(),
            /** Absent means legacy, HTML-only. See TEXT_FORMAT_VERSION. */
            textFormat: z.number().int().nonnegative().optional()
        })
        .extend(LayerBaseSchema.shape),
    z
        .object({
            type: z.literal('map'),
            style: z.enum(MAP_STYLE_IDS).default(DEFAULT_MAP_STYLE_ID),
            /** Authoring viewport pixels per stage pixel; keeps editor framing on the wall. */
            viewportScale: z.number().positive().optional(),
            view: z.object({
                latitude: z.number(),
                longitude: z.number(),
                zoom: z.number(),
                bearing: z.number(),
                pitch: z.number()
            })
        })
        .extend(LayerBaseSchema.shape),
    z
        .object({
            type: z.literal('web'),
            programValues: ProgramValuesSchema,
            url: z.string(),
            proxy: z.boolean().optional(),
            scale: z.number().default(1),
            stillImage: z.string().optional(),
            stillImageSizes: OptionalSizesSchema,
            blurhash: z.string().optional()
        })
        .extend(LayerBaseSchema.shape),
    z
        .object({
            type: z.literal('line'),
            line: z.array(z.number()),
            linePaths: z.array(z.array(z.number())).optional(),
            strokeColor: z.string(),
            strokeDash: z.array(z.number()),
            strokeWidth: z.number()
        })
        .extend(LayerBaseSchema.shape),
    z
        .object({
            type: z.literal('shape'),
            shape: z.enum(['rectangle', 'oval']),
            fill: z.string(),
            strokeColor: z.string(),
            strokeDash: z.array(z.number()),
            strokeWidth: z.number(),
            cornerRadius: z.number().nonnegative().default(0)
        })
        .extend(LayerBaseSchema.shape)
]);

export const LayerSchema = z.preprocess(migrateLegacyLayer, LayerVariantSchema);

export type Layer = z.infer<typeof LayerSchema>;

/** A screen program from the project's code (`slides/Name/screen.tsx`). */
export const ScreenProgramSchema = z
    .object({
        kind: z.literal('slide'),
        name: z
            .string()
            .regex(/^[A-Za-z][A-Za-z0-9_-]*$/)
            .max(128),
        cue: z.string().max(256).optional(),
        restart: z.boolean().optional(),
        parameters: ProgramValuesSchema
    })
    .strict();
export type ScreenProgram = z.infer<typeof ScreenProgramSchema>;

/** Backgrounds that ship with Vizzy (decision 88). They are never files in a project. */
export const BUILT_IN_BACKGROUNDS = ['solid', 'waves', 'particle', 'i-pattern'] as const;
export type BuiltInStyle = (typeof BUILT_IN_BACKGROUNDS)[number];
const colour = z.string().min(1).max(64);
export const BuiltInBackgroundSchema = z
    .object({
        kind: z.literal('builtin'),
        style: z.enum(BUILT_IN_BACKGROUNDS),
        backgroundColor: colour,
        atmosphereColor: colour,
        motifColor1: colour,
        motifColor2: colour,
        noiseSeed: z.int().min(0).max(9999),
        speedFactor: z.number().min(0).max(20)
    })
    .strict();
export type BuiltInBackground = z.infer<typeof BuiltInBackgroundSchema>;

/**
 * A slide's one background (decision 88): a built-in style or a screen program. The wall runs
 * either live; the editor shows a still. Stored as the slide's `program`.
 */
export const SlideProgramSchema = z.discriminatedUnion('kind', [
    ScreenProgramSchema,
    BuiltInBackgroundSchema
]);
export type SlideProgram = z.infer<typeof SlideProgramSchema>;

export const slideMeta = z.object({
    id: z.string(),
    order: z.number(),
    name: z.string(),
    program: SlideProgramSchema.optional()
});
