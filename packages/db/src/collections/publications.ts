import { ObjectId, type Db, type ClientSession } from 'mongodb';

/** A release is a saved snapshot. A publication is one change to a format's pointer. */
export type Publication = {
    _id: string;
    _version: 1;
    project: string;
    format: string;
    sequence: number;
    releaseId: string | null;
    previousReleaseId: string | null;
    releaseNumber: number | null;
    kind: 'baseline' | 'publish' | 'rollback' | 'restore' | 'unpublish';
    by: string | null;
    at: number | null;
};
const rows = (db: Db) => db.collection<Publication>('publications');
const key = (project: string, format: string, n: number) =>
    JSON.stringify([project, format]) + ':' + String(n).padStart(16, '0');

export function publicationLog(
    db: Db,
    project: string,
    format: string,
    before = Number.MAX_SAFE_INTEGER,
    session?: ClientSession
) {
    return rows(db)
        .find(
            { _id: { $gte: key(project, format, 1), $lt: key(project, format, before) } },
            { session }
        )
        .sort({ _id: -1 });
}

async function baseline(
    db: Db,
    project: string,
    format: string,
    id: string,
    session?: ClientSession
): Promise<Publication> {
    const commit = await db
        .collection('commits')
        .findOne(
            { _id: new ObjectId(id), projectId: new ObjectId(project), stageId: format },
            { session, projection: { releaseNumber: 1 } }
        );
    if (!commit) throw Error('Published snapshot is missing or belongs to a different format.');
    return {
        _id: key(project, format, 1),
        _version: 1,
        project,
        format,
        sequence: 1,
        releaseId: id,
        previousReleaseId: null,
        releaseNumber: commit.releaseNumber ?? null,
        kind: 'baseline',
        by: null,
        at: null
    };
}

/** Existing installations know the pointer, not who last changed it or when. */
export async function capturePublications(db: Db) {
    const projects = db
        .collection('projects')
        .find(
            { stages: { $elemMatch: { publishedCommitId: { $ne: null } } } },
            { projection: { stages: 1 } }
        );
    for await (const p of projects) {
        for (const stage of p.stages ?? []) {
            if (!stage.publishedCommitId) continue;
            const project = String(p._id);
            if (await publicationLog(db, project, stage.id).limit(1).next()) continue;
            const first = await baseline(db, project, stage.id, String(stage.publishedCommitId));
            await rows(db).updateOne(
                { _id: first._id },
                { $setOnInsert: first },
                { upsert: true, writeConcern: { w: 'majority' } }
            );
        }
    }
}

export type PublicationChange = {
    project: string;
    format: string;
    before: string | null;
    by: string;
};
export async function appendPublication(
    db: Db,
    session: ClientSession,
    change: PublicationChange,
    id: string | null,
    number: number | null,
    reused: boolean
) {
    const { project, format, before, by } = change;
    if (id === before) return;
    let previous = await publicationLog(db, project, format, undefined, session).limit(1).next();
    if (!previous && before) {
        previous = await baseline(db, project, format, before, session);
        await rows(db).insertOne(previous, { session });
    }
    if (previous && (previous._version !== 1 || previous.releaseId !== before))
        throw Error('Publication history changed. Check the current release and try again.');
    const sequence = (previous?.sequence ?? 0) + 1;
    const kind = !id
        ? 'unpublish'
        : !reused
          ? 'publish'
          : previous?.kind !== 'rollback' &&
              previous?.kind !== 'unpublish' &&
              previous?.previousReleaseId === id
            ? 'rollback'
            : 'restore';
    await rows(db).insertOne(
        {
            _id: key(project, format, sequence),
            _version: 1,
            project,
            format,
            sequence,
            releaseId: id,
            previousReleaseId: before,
            releaseNumber: number,
            kind,
            by,
            at: Date.now()
        },
        { session }
    );
}

/** Verify ordered transitions and their immutable targets before accepting a restored database.
 * A format without a log is a valid upgrade source. Never invent the rest of its history. */
export async function checkPublications(db: Db) {
    const errors: string[] = [];
    let last: Publication | undefined;
    let targets = new Map<string, unknown>();
    let active: string | null | undefined;
    const finish = () => {
        if (last && last.releaseId !== active)
            errors.push(
                'Publication history differs from the current release for ' +
                    last.project +
                    '/' +
                    last.format
            );
    };
    for await (const entry of rows(db).find().sort({ _id: 1 })) {
        const { project, format, sequence, kind, releaseId, releaseNumber, previousReleaseId } =
            entry;
        if (!last || last.project !== project || last.format !== format) {
            finish();
            last = undefined;
            if (!ObjectId.isValid(project) || typeof format !== 'string')
                return ['Invalid publication project or format'];
            const projectId = new ObjectId(project);
            const row = await db
                .collection('projects')
                .findOne({ _id: projectId }, { projection: { stages: 1 } });
            const stage = row?.stages?.find((s: { id: string }) => s.id === format);
            active = stage
                ? stage.publishedCommitId
                    ? String(stage.publishedCommitId)
                    : null
                : undefined;
            targets = new Map(
                (
                    await db
                        .collection('commits')
                        .find(
                            { projectId, stageId: format, releaseNumber: { $exists: true } },
                            { projection: { releaseNumber: 1 } }
                        )
                        .toArray()
                ).map((s) => [String(s._id), s.releaseNumber])
            );
        }
        if (
            entry._version !== 1 ||
            entry._id !== key(project, format, sequence) ||
            sequence !== (last?.sequence ?? 0) + 1 ||
            previousReleaseId !== (last?.releaseId ?? null) ||
            !['baseline', 'publish', 'rollback', 'restore', 'unpublish'].includes(kind) ||
            (kind === 'baseline' && sequence !== 1) ||
            (kind === 'unpublish'
                ? releaseId !== null || releaseNumber !== null || !previousReleaseId
                : !releaseId ||
                  !Number.isSafeInteger(releaseNumber) ||
                  targets.get(releaseId) !== releaseNumber)
        )
            errors.push('Invalid publication history at ' + entry._id);
        last = entry;
    }
    finish();
    return errors;
}
