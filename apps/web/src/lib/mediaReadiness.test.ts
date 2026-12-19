import { expect, test } from 'bun:test';

import {
    assetProcessingLabel,
    canPlaceAsset,
    isAssetProcessing,
    toLibraryAsset,
    transferLabel
} from './mediaUtils';
const base = { id: '1', name: 'clip', url: 'clip.mp4', mimeType: 'video/mp4' };
test('video transfer, processing, failure and placement are distinct', () => {
    const processing = toLibraryAsset({ ...base, mediaProcessing: true });
    expect(assetProcessingLabel(processing)).toBe('Preparing video');
    expect(assetProcessingLabel(toLibraryAsset({ ...processing, mediaProgress: 42 }))).toBe(
        'Preparing video 42%'
    );
    expect(isAssetProcessing(processing)).toBe(true);
    expect(canPlaceAsset(processing, { allowProcessing: true })).toBe(false);
    const failed = toLibraryAsset({
        ...base,
        mediaFailure: { code: 'truncated', jobId: null, at: 1 }
    });
    // The card says why, not only that it failed (AUT-54).
    expect(assetProcessingLabel(failed)).toBe('The file is truncated');
    expect(isAssetProcessing(failed)).toBe(false);
    expect(canPlaceAsset(failed)).toBe(false);
    expect(canPlaceAsset(toLibraryAsset(base))).toBe(true);
    expect(
        assetProcessingLabel(
            toLibraryAsset({ ...base, mimeType: 'image/png', mediaProcessing: true })
        )
    ).toBe('Preparing image');
});
test('missing transfer metadata never implies ready', () => {
    expect(transferLabel({})).toBe('Uploaded');
    expect(transferLabel({ xhr: { getResponseHeader: () => 'processing' } })).toContain(
        'being prepared'
    );
});
