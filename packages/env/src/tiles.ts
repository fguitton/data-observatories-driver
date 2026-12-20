import { isAbsolute } from 'node:path';

import { z } from 'zod';

export type ImageUploadPolicy =
    | { enabled: false }
    | { enabled: true; tilePixels: number; tileEdge: number; maxPixels: number };

type ImageUploadSettings = {
    IMAGE_DEEP_ZOOM_UPLOADS_ENABLED?: string;
    IMAGE_DEEP_ZOOM_TILE_PIXELS?: string;
    IMAGE_DEEP_ZOOM_TILE_EDGE?: string;
    IMAGE_DEEP_ZOOM_MAX_PIXELS?: string;
};

const EnabledSettings = z.object({
    IMAGE_DEEP_ZOOM_TILE_PIXELS: z.coerce.number().int().positive().default(24_000_000),
    IMAGE_DEEP_ZOOM_TILE_EDGE: z.coerce.number().int().positive().default(8192),
    // Match do-image's default, with an optional deployment-specific override.
    IMAGE_DEEP_ZOOM_MAX_PIXELS: z.coerce.number().int().positive().default(16_000_000_000)
});

export function readImageUploadPolicy(settings: ImageUploadSettings): ImageUploadPolicy {
    const flag = (settings.IMAGE_DEEP_ZOOM_UPLOADS_ENABLED ?? 'false').trim().toLowerCase();
    if (['', '0', 'false', 'off', 'no'].includes(flag)) return { enabled: false };
    if (!['1', 'true', 'on', 'yes'].includes(flag)) {
        throw new Error('Invalid IMAGE_DEEP_ZOOM_UPLOADS_ENABLED.');
    }
    const values = EnabledSettings.parse({
        ...settings,
        // @repo/env exposes an unset value as an empty string.
        IMAGE_DEEP_ZOOM_MAX_PIXELS: settings.IMAGE_DEEP_ZOOM_MAX_PIXELS?.trim() || undefined
    });
    return {
        enabled: true,
        tilePixels: values.IMAGE_DEEP_ZOOM_TILE_PIXELS,
        tileEdge: values.IMAGE_DEEP_ZOOM_TILE_EDGE,
        maxPixels: values.IMAGE_DEEP_ZOOM_MAX_PIXELS
    };
}

const UploadSettings = z.object({
    IMAGE_DEEP_ZOOM_NODE_ID: z.string().trim().min(1).max(120)
});

/** The web process only needs the destination, not the worker's executable paths. */
export function readImageTileUploadSettings(settings: Record<string, unknown>) {
    return { nodeId: UploadSettings.parse(settings).IMAGE_DEEP_ZOOM_NODE_ID };
}

export type ImageTileUploadSettings = ReturnType<typeof readImageTileUploadSettings>;

export const TileWorkerSettings = UploadSettings.extend({
    IMAGE_DEEP_ZOOM_WORKERS: z.coerce.number().int().min(1).max(8).default(1),
    IMAGE_DEEP_ZOOM_THREADS: z.coerce.number().int().min(1).max(16).default(2),
    IMAGE_DEEP_ZOOM_TIMEOUT_MS: z.coerce.number().int().positive().default(3_600_000),
    IMAGE_TILE_WORKER_NODE: z.string().refine(isAbsolute, 'Use an explicit absolute Node path.'),
    IMAGE_TILE_WORKER_PATH: z.string().refine(isAbsolute, 'Use an absolute worker entry path.')
});
