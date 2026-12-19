import { expect, test } from 'bun:test';

import {
    assetProcessingLabel,
    canPlaceAsset,
    isAssetProcessing,
    mediaStateHeaders,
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
    expect(transferLabel({}).text).toBe('Uploaded');
    expect(transferLabel({ xhr: { getResponseHeader: () => 'processing' } }).text).toContain(
        'being prepared'
    );
});
test('a file that arrived but failed processing says why on the upload sheet', () => {
    const failure = { code: 'truncated' as const, jobId: 'job', at: 1 };
    const headers = mediaStateHeaders({ mediaFailure: failure, mediaProcessing: false });
    expect(headers).toEqual({
        'X-Vizzy-Media-State': 'failed',
        'X-Vizzy-Media-Failure': 'truncated'
    });
    expect(mediaStateHeaders({ mediaProcessing: true })).toEqual({
        'X-Vizzy-Media-State': 'processing'
    });
    expect(mediaStateHeaders({ deepZoom: { status: 'ready' } })).toEqual({
        'X-Vizzy-Media-State': 'ready'
    });
    const xhr = { getResponseHeader: (name: string) => headers[name] ?? null };
    expect(transferLabel({ xhr })).toEqual({ text: 'The file is truncated', failure: 'truncated' });
    const unnamed = {
        getResponseHeader: (name: string) => (name.endsWith('State') ? 'failed' : null)
    };
    expect(transferLabel({ xhr: unnamed }).failure).toBe('unknown');
});
