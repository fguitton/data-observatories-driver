import type { AssetDocument } from '@repo/db/documents';

import { assetProcessingLabel, toLibraryAsset } from './mediaUtils';

export type Upload = Omit<AssetDocument, '_id'>;
export function mediaKind(asset: Upload) {
    const mime = asset.mimeType;
    if (mime?.startsWith('video/') || (!mime && /\.(mp4|mov|webm|avi|mkv)$/i.test(asset.url)))
        return 'video';
    if (
        mime?.startsWith('image/') ||
        asset.deepZoom ||
        (!mime && /\.(png|jpg|jpeg|webp|avif|gif|svg)$/i.test(asset.url))
    )
        return 'image';
    return null;
}
export function pendingUpload(asset: Upload) {
    return (
        assetProcessingLabel(toLibraryAsset(asset)) ||
        (asset.deepZoom && asset.deepZoom.status !== 'ready' ? 'Tiles unavailable' : null)
    );
}
