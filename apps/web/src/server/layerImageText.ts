import { projectLibraryCollections } from '@repo/db/project-library';
import { ObjectId, type Db } from 'mongodb';

import { ocrEligible } from './imageTextPolicy';
import { imageTextStamp } from './librarySearch';

/** Enough recognised text to search one poster; the rest stays in the library. */
export const LAYER_IMAGE_TEXT_CHARS = 4000;

/**
 * The text recognised in a slide's library images, by asset key (`/api/assets/<key>`). Only the
 * project's own media and shared media count, and only text read from the asset as it is now.
 */
export async function layerImageText(
    db: Db,
    projectId: string,
    keys: readonly string[]
): Promise<Record<string, string>> {
    const wanted = [...new Set(keys.filter(Boolean))];
    if (!wanted.length || !ObjectId.isValid(projectId)) return {};
    const { assets, imageText } = projectLibraryCollections(db);
    const found = await assets
        .find(
            {
                url: { $in: wanted },
                hidden: { $ne: true },
                deletedAt: null,
                $or: [{ projectId: new ObjectId(projectId) }, { public: true }]
            },
            {
                projection: {
                    url: 1,
                    previewUrl: 1,
                    sizes: 1,
                    updatedAt: 1,
                    size: 1,
                    _version: 1,
                    mimeType: 1,
                    deepZoom: 1,
                    deepZoomJobId: 1,
                    hidden: 1,
                    deletedAt: 1
                }
            }
        )
        .toArray();
    const readable = found.filter((asset) => ocrEligible(asset));
    if (!readable.length) return {};
    const rows = await imageText
        .find(
            { _id: { $in: readable.map((asset) => asset._id) }, text: { $type: 'string' } },
            { projection: { stamp: 1, text: 1 } }
        )
        .toArray();
    const byId = new Map(rows.map((row) => [String(row._id), row]));
    const texts: Record<string, string> = {};
    for (const asset of readable) {
        const row = byId.get(String(asset._id));
        if (!row || row.stamp !== imageTextStamp(asset) || typeof row.text !== 'string') continue;
        const text = row.text.replace(/\s+/g, ' ').trim();
        if (text) texts[asset.url as string] = text.slice(0, LAYER_IMAGE_TEXT_CHARS);
    }
    return texts;
}
