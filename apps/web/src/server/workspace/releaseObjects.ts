import type { Bundle } from './build';

// The bundle itself is immutable but it names additional objects fetched at playback.
export function releaseObjects(bundle: Pick<Bundle, 'assets' | 'assetParts' | 'media'>) {
    const hashes = new Set<string>();
    for (const hash of Object.values(bundle.assets ?? {})) hashes.add(hash);
    for (const parts of Object.values(bundle.assetParts ?? {})) {
        if (!Array.isArray(parts) || !parts.length) throw Error('Invalid release asset parts');
        for (const part of parts) hashes.add(part);
    }
    for (const media of Object.values(bundle.media ?? {})) hashes.add(media.index);
    for (const hash of hashes)
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))
            throw Error('Invalid release object');
    return hashes;
}
