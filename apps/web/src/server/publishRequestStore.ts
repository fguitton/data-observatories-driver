import type { Collection, ObjectId } from 'mongodb';

import { publishedMail, type PublishRequest } from '~/lib/publishRequests';

/** An *Ask to publish* request, kept until the format is published (rows 8 and 26). */
export type StoredPublishRequest = Omit<PublishRequest, 'id'> & {
    _id: ObjectId;
    versionId: string | null;
    at: Date;
    publishedAt?: Date;
};
export type PublishRequests = Collection<StoredPublishRequest>;
type Mail = ReturnType<typeof publishedMail>;

/**
 * Publishing a format answers every open request for it: each person who asked is told once, by
 * name of who published and what, and the requests close. Mail is best effort: a failed message
 * is logged, and the publish stands.
 */
export async function answerRequests(
    requests: PublishRequests,
    send: ((to: string, mail: Mail) => Promise<void>) | null,
    published: {
        projectId: string;
        stageId: string;
        by: string;
        version: string | null;
        origin: string;
    }
) {
    const open = await requests
        .find({
            projectId: published.projectId,
            stageId: published.stageId,
            publishedAt: { $exists: false }
        })
        .toArray();
    if (!open.length) return [];
    await requests.updateMany(
        { _id: { $in: open.map((r) => r._id) }, publishedAt: { $exists: false } },
        { $set: { publishedAt: new Date() } }
    );
    const told = [...new Set(open.map((r) => r.from.email))];
    for (const email of told) {
        const request = open.find((r) => r.from.email === email)!;
        try {
            await send?.(email, publishedMail(request, published, published.origin));
        } catch (error) {
            console.warn('[Publish] Could not tell the person who asked', error);
        }
    }
    return told;
}
