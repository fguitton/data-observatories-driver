import type { ClientSession, Db } from 'mongodb';
import '@tanstack/react-start/server-only';
import { ObjectId } from 'mongodb';

import {
    supportedCommit,
    RELEASE_SEQUENCES,
    releaseSequenceKey,
    type ReleaseSequence
} from './commits.collection';
import { commitStage } from './stageMigrations';

/** A saved version with a publish history, numbered already or not. */
export type ReleaseCandidate = {
    id: string;
    projectId: string;
    stageId: string;
    /** When it was first published, from the audit log; missing when the log has no record. */
    firstPublishedAt?: number;
    createdAt: number;
    /** Given by a publish after numbers were stored, or by an earlier backfill. */
    releaseNumber?: number;
};

export type PlannedRelease = { id: string; key: string; releaseNumber: number };
/** A format left as it is: numbering it would put releases out of publish order. */
export type RefusedFormat = { key: string; reason: string };

const publishedAt = (c: ReleaseCandidate) => c.firstPublishedAt ?? c.createdAt;

/**
 * Number existing releases per format in the order they were first published (decision 92).
 * Versions with no publish record follow their creation time. New numbers continue after the
 * format's counter, so a number already given is never reused.
 *
 * A format is refused, and left unchanged, when a version that still needs a number was first
 * published before one that already has one (for example an old release published again after
 * the upgrade): appending would invert the order, and renumbering would change release names
 * people already see. The operator decides what to do with a refused format.
 */
export function planReleaseNumbers(
    candidates: ReleaseCandidate[],
    counters: Map<string, number>
): { plan: PlannedRelease[]; refused: RefusedFormat[] } {
    const byFormat = new Map<string, ReleaseCandidate[]>();
    for (const c of candidates) {
        const key = releaseSequenceKey(c.projectId, c.stageId);
        byFormat.set(key, [...(byFormat.get(key) ?? []), c]);
    }
    const plan: PlannedRelease[] = [];
    const refused: RefusedFormat[] = [];
    for (const [key, rows] of byFormat) {
        // The counter may legitimately lead surviving releases. It must never
        // lag, even on a fully numbered restore with nothing to backfill.
        const numbered = rows.flatMap((r) =>
            r.releaseNumber === undefined ? [] : [r.releaseNumber]
        );
        const counter = counters.get(key);
        let reason: string | undefined;
        if (numbered.some((n) => !Number.isSafeInteger(n) || n < 1))
            reason = 'invalid release number';
        else if (new Set(numbered).size !== numbered.length) reason = 'duplicate release number';
        else if (!counters.has(key)) {
            if (numbered.length) reason = 'missing release counter';
        } else if (counter === undefined || !Number.isSafeInteger(counter) || counter < 1)
            reason = 'invalid release counter';
        else if (numbered.some((n) => n > counter))
            reason = 'release counter is behind a saved release';
        if (reason) {
            refused.push({ key, reason });
            continue;
        }
        rows.sort((a, b) => publishedAt(a) - publishedAt(b) || a.id.localeCompare(b.id));
        const unnumbered = rows.filter((r) => r.releaseNumber === undefined);
        if (!unnumbered.length) continue;
        const lastNumbered = rows.map((r) => r.releaseNumber !== undefined).lastIndexOf(true);
        const firstUnnumbered = rows.findIndex((r) => r.releaseNumber === undefined);
        if (lastNumbered > firstUnnumbered) {
            refused.push({
                key,
                reason:
                    unnumbered.length +
                    ' release(s) were first published before an already numbered one'
            });
            continue;
        }
        let last = counter ?? 0;
        if (!Number.isSafeInteger(last + unnumbered.length)) {
            refused.push({ key, reason: 'release counter exhausted' });
            continue;
        }
        for (const row of unnumbered) plan.push({ id: row.id, key, releaseNumber: ++last });
    }
    return { plan, refused };
}

/**
 * The one-off backfill for decision 92, run by `apps/web/tools/number-releases.ts`. A release is a
 * saved version with a publish history: published now, or with a `STAGE_PUBLISHED` record in the
 * audit log. A sealed release artifact alone is not one, because it is sealed before the publish
 * that may then be refused. Dry run unless `apply`. Applying numbers each format in one
 * transaction with its counter, so a publish or another backfill running meanwhile neither shares
 * a number nor leaves a gap; a format whose numbers changed since the plan is planned again.
 */
export async function numberExistingReleases(
    db: Db,
    apply: boolean,
    freezePublications: string[] = []
): Promise<{ plan: PlannedRelease[]; refused: RefusedFormat[] }> {
    const candidates = await releaseCandidates(db, undefined, apply ? [] : freezePublications);

    const sequences = db.collection<ReleaseSequence>(RELEASE_SEQUENCES);
    const counters = new Map((await sequences.find({}).toArray()).map((s) => [s._id, s.last]));
    const planned = planReleaseNumbers(candidates, counters);
    const formats = new Set(candidates.map((c) => releaseSequenceKey(c.projectId, c.stageId)));
    for (const [key, last] of counters)
        if (!formats.has(key) && (!Number.isSafeInteger(last) || last < 1))
            planned.refused.push({ key, reason: 'invalid release counter' });
    if (!apply || planned.refused.length) return planned;
    const plan: PlannedRelease[] = [];
    const refused = [...planned.refused];
    for (const key of new Set(planned.plan.map((r) => r.key))) {
        const result = await db.client.withSession((session) =>
            session.withTransaction(
                async () => {
                    // Plan this format again inside the transaction, from what it reads now.
                    const rows = (await releaseCandidates(db, session)).filter(
                        (c) => releaseSequenceKey(c.projectId, c.stageId) === key
                    );
                    const counter = await sequences.findOne({ _id: key }, { session });
                    const again = planReleaseNumbers(
                        rows,
                        new Map(counter ? [[key, counter.last]] : [])
                    );
                    if (again.refused.length || !again.plan.length) return again;
                    for (const row of again.plan) {
                        const updated = await db.collection('commits').updateOne(
                            {
                                ...supportedCommit(),
                                _id: new ObjectId(row.id),
                                releaseNumber: { $exists: false }
                            },
                            { $set: { releaseNumber: row.releaseNumber } },
                            { session }
                        );
                        if (!updated.matchedCount)
                            throw Error('Release changed or unsupported schema on ' + row.id);
                    }
                    await sequences.updateOne(
                        { _id: key },
                        { $set: { last: again.plan.at(-1)!.releaseNumber } },
                        { upsert: true, session }
                    );
                    return again;
                },
                { writeConcern: { w: 'majority' }, readConcern: { level: 'snapshot' } }
            )
        );
        plan.push(...result.plan);
        refused.push(...result.refused);
    }
    return { plan, refused };
}

async function releaseCandidates(
    db: Db,
    session?: ClientSession,
    freezePublications: string[] = []
): Promise<ReleaseCandidate[]> {
    const projects = await db
        .collection('projects')
        .find({}, { projection: { stages: 1, publishedCommitId: 1 }, session })
        .toArray();
    const published = projects.flatMap((p) =>
        ((p.stages ?? [p]) as { publishedCommitId?: unknown }[])
            .map((s) => s.publishedCommitId)
            .filter((id) => !!id)
            .map(String)
    );
    const records = await db
        .collection('audits')
        .aggregate<{ _id: string; at: number }>(
            [
                {
                    $match: {
                        action: 'STAGE_PUBLISHED',
                        'changes.publishedCommitId': { $type: 'string' }
                    }
                },
                {
                    $group: {
                        _id: '$changes.publishedCommitId',
                        at: {
                            $min: {
                                $convert: {
                                    input: {
                                        $cond: [
                                            { $eq: [{ $type: '$createdAt' }, 'string'] },
                                            { $toDate: '$createdAt' },
                                            '$createdAt'
                                        ]
                                    },
                                    to: 'long'
                                }
                            }
                        }
                    }
                }
            ],
            { session }
        )
        .toArray();
    const firstPublished = new Map(records.map((r) => [r._id, r.at]));
    const ids = [...new Set([...published, ...firstPublished.keys()])].filter((id) =>
        ObjectId.isValid(id)
    );
    const unsupported = await db
        .collection('commits')
        .findOne(
            { _id: { $in: ids.map((id) => new ObjectId(id)) }, $nor: [supportedCommit()] },
            { projection: { _id: 1 }, session }
        );
    if (unsupported) throw Error('Unsupported release schema on ' + String(unsupported._id));
    const rows = await db
        .collection('commits')
        .find<{
            _id: ObjectId;
            projectId: unknown;
            stageId: string;
            createdAt: number | Date;
            legacyPublishedFrom?: string;
            releaseNumber?: number;
        }>(
            {
                // Withdrawn publications can outlive their audit history.
                $or: [
                    { _id: { $in: freezePublications.map((id) => new ObjectId(id)) } },
                    {
                        isMutableHead: { $ne: true },
                        $or: [
                            { _id: { $in: ids.map((id) => new ObjectId(id)) } },
                            { legacyPublishedFrom: { $exists: true } },
                            { releaseNumber: { $exists: true } }
                        ]
                    }
                ],
                isAutoSave: { $ne: true }
            },
            {
                projection: {
                    projectId: 1,
                    stageId: 1,
                    createdAt: 1,
                    legacyPublishedFrom: 1,
                    releaseNumber: 1
                },
                session
            }
        )
        .toArray();
    return rows.map((r) => ({
        id: r._id.toHexString(),
        projectId: String(r.projectId),
        stageId: commitStage(r),
        firstPublishedAt: firstPublished.get(r.legacyPublishedFrom ?? r._id.toHexString()),
        createdAt: r.createdAt instanceof Date ? r.createdAt.getTime() : Number(r.createdAt),
        ...(Object.hasOwn(r, 'releaseNumber') ? { releaseNumber: r.releaseNumber ?? NaN } : {})
    }));
}
