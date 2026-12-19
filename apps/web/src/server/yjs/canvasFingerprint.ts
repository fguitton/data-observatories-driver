import { createHash } from 'node:crypto';

/** Identifies a slide's stored layers, so a canvas checkpoint is used only with the layers it made. */
export function fingerprint(layers: unknown) {
    return createHash('sha256').update(JSON.stringify(layers)).digest('hex');
}
