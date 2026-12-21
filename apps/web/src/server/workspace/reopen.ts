import {
    matchesSnapshot,
    type CommitsCollection,
    type VersionsCollection,
    type PublicDoc
} from '@repo/db/collections';
import type { VersionDocument } from '@repo/db/documents';
import type { ClientSession } from 'mongodb';

import type { Project } from './mergeIntoMain';
import { same } from './saveVersion';
import { WorkspaceError, type Head, type Repository, type WorkspaceDB } from './store';

const unsafe = () =>
    new WorkspaceError(
        'Cannot prove a safe starting version or clean drafts. Restore the archived experiment in Studio, or push with a new name.',
        409
    );

/** The Git transport has already verified fast-forward ancestry and the single merge-base.
 * Only replace clean copies. Explicit restore always keeps all drafts verbatim. */
export async function reopenExperiment(
    deps: { commits: CommitsCollection; versions: VersionsCollection; workspace: WorkspaceDB },
    project: Project,
    main: Repository,
    mainHead: Head,
    ref: Repository,
    archived: Head,
    candidates: PublicDoc<VersionDocument>[],
    patch: Pick<Head, 'commit' | 'pack' | 'files' | 'lastPush'>,
    by: string,
    record: (session: ClientSession, details: Record<string, string | boolean>) => Promise<void>,
    pair?: (head: Head, session: ClientSession) => Promise<void>
) {
    const base = [...candidates].sort((a, b) => (b.number ?? 0) - (a.number ?? 0))[0];
    const key = ref.branch;
    const stages = project.stages.filter((s) => s.headCommitId && !s.archivedAt);
    if (
        !key ||
        !archived.gitHidden ||
        archived.dirty ||
        archived.origin?.pending ||
        !base ||
        base.branch !== '' ||
        base.projectId !== project.id ||
        !base.configuration ||
        !base.number ||
        !stages.length ||
        base.snapshots.length !== stages.length
    )
        throw unsafe();
    const copies: {
        head: string;
        stageId: string;
        revision: number;
        parentId: string;
        start: PublicDoc<import('@repo/db/documents').CommitDocument>;
    }[] = [];
    let prior: PublicDoc<VersionDocument> | undefined;
    for (const stage of stages) {
        const rows = await deps.commits.findByProjectStage(project.id, stage.id);
        const own = rows.find((c) => c.isMutableHead && c.workspaceBranch === key);
        const parent = rows.find((c) => c.id === own?.parentId);
        const start = rows.find((c) => matchesSnapshot(base, c));
        if (
            !own ||
            !parent?.versionId ||
            !start ||
            !same(parent.content.slides, own.content.slides)
        )
            throw unsafe();
        prior ??= (await deps.versions.findById(parent.versionId)) ?? undefined;
        if (!prior || !matchesSnapshot(prior, parent) || prior.sourceCommit !== archived.commit)
            throw unsafe();
        copies.push({
            stageId: stage.id,
            head: own.id,
            revision: own.contentRevision ?? 0,
            parentId: parent.id,
            start
        });
    }
    const previous = prior?.configuration;
    if (!previous) throw unsafe();
    const settings = base.configuration.value;
    const reopened = { baseVersion: base.id, number: base.number, by, at: Date.now() };
    return deps.workspace.client.withSession((session) =>
        session.withTransaction(
            async () => {
                await main.assertHead(mainHead, session);
                const current = await deps.versions.configuration(project.id, key, session);
                if (
                    !same(previous.value, current.value) ||
                    !(await deps.commits.workingSetMatches(
                        session,
                        project.id,
                        project.stages,
                        key,
                        copies,
                        true
                    ))
                )
                    throw unsafe();
                const open = await ref.changeRef(archived, { hidden: false }, session);
                await deps.versions.mergeSettings(
                    session,
                    project.id,
                    key,
                    current.version,
                    settings,
                    by
                );
                for (const copy of copies)
                    await deps.commits.restartExperiment(
                        session,
                        copy.head,
                        copy.revision,
                        copy.parentId,
                        copy.start
                    );
                const next = await ref.stage(
                    open,
                    { ...patch, dirty: false, moves: [], reopened },
                    session,
                    { by }
                );
                await pair?.(next, session);
                await record(session, {
                    event: 'BRANCH_REOPENED',
                    branch: key,
                    baseVersion: base.id,
                    source: next.commit
                });
                return next;
            },
            { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }
        )
    );
}
