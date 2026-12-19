import '@tanstack/react-start/server-only';
import { createSmtpTransport } from '@repo/auth/smtp';
import { getSmtpConfig } from '@repo/db/config';
import { env } from '@repo/env';
import { ObjectId } from 'mongodb';

import {
    publishRequestMail,
    publishRequestRecipients,
    type PublishRequest,
    type PublishRequestPerson
} from '~/lib/publishRequests';
import { collections } from '~/server/collections';

import { answerRequests } from './publishRequestStore';

const recent = new Map<string, number>();
const REPEAT_MS = 10 * 60 * 1000;

/**
 * Keeps the request and sends it; the same person asks about the same project at most once in
 * ten minutes. The email links to the request, so the Publish sheet opens on it (row 8).
 */
export async function sendPublishRequest(
    request: Omit<PublishRequest, 'id'> & { versionId: string | null }
) {
    const key = request.from.email + '/' + request.projectId;
    const last = recent.get(key);
    if (last && Date.now() - last < REPEAT_MS)
        throw new Error('You asked a few minutes ago. They have your request.');
    const smtp = await getSmtpConfig();
    if (!smtp) throw new Error('Vizzy cannot send email yet. Ask an administrator to set it up.');
    const people = await collections.users
        .find({}, { projection: { email: 1, name: 1, role: 1, trustedPublisher: 1, banned: 1 } })
        .toArray();
    const to = publishRequestRecipients(people as PublishRequestPerson[], request.from.email);
    if (!to.length) throw new Error('Nobody here may publish yet. Ask an administrator.');
    const _id = new ObjectId();
    await collections.publishRequests.insertOne({ ...request, _id, at: new Date() });
    const mail = publishRequestMail({ ...request, id: String(_id) }, env.VITE_BASE_URL);
    const transport = await createSmtpTransport(smtp);
    // One message each, so nobody sees the other recipients' addresses.
    for (const address of to) await transport.sendMail({ from: smtp.from, to: address, ...mail });
    recent.set(key, Date.now());
    return { asked: to.length };
}

/** The open request a publisher followed from the email, or null when it is answered or gone. */
export async function findPublishRequest(projectId: string, requestId: string) {
    if (!ObjectId.isValid(requestId)) return null;
    const row = await collections.publishRequests.findOne({
        _id: new ObjectId(requestId),
        projectId,
        publishedAt: { $exists: false }
    });
    return row
        ? {
              id: String(row._id),
              stageId: row.stageId,
              versionId: row.versionId,
              version: row.version,
              from: row.from.name?.trim() || row.from.email,
              at: row.at.getTime()
          }
        : null;
}

/** After a publish: tells the people who asked for this format (row 26). */
export async function tellRequesters(published: {
    projectId: string;
    stageId: string;
    by: string;
    version: string | null;
}) {
    const smtp = await getSmtpConfig();
    const transport = smtp ? await createSmtpTransport(smtp) : null;
    return answerRequests(
        collections.publishRequests,
        transport
            ? async (to, mail) => {
                  await transport.sendMail({ from: smtp!.from, to, ...mail });
              }
            : null,
        { ...published, origin: env.VITE_BASE_URL }
    );
}
