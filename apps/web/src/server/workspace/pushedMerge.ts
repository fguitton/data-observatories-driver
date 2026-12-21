import { matchesSnapshot } from '@repo/db/collections';
import type { ClientSession } from 'mongodb';

import { mergeSlides } from '~/lib/slideMerge';
import { divergence } from '~/lib/versionGraph';

import type { Landing } from './git';
import {
    MergeRefused,
    prepareSlides,
    workingCopies,
    type MergeDeps,
    type Plan,
    type Project
} from './mergeIntoMain';
import { buildVersion, holding, same } from './saveVersion';
import { repository, WorkspaceError, type Head, type PushedSlides } from './store';
import { settingsPlan } from './versionSettings';

type Session<T> = (session: ClientSession) => Promise<T>;

function transaction<T>(deps: MergeDeps, work: Session<T>) {
    return deps.workspace.client.withSession((session) =>
        session.withTransaction(() => work(session), {
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' }
        })
    );
}

export type Landed = {
    head: Head;
    /** The merged branch's head after it was archived. */
    archived: Head | null;
};

/**
 * Lands a push on an existing branch (VER-60). When the push brings a Git merge of another open
 * branch, that branch's latest slides merge into this branch's working copies three-way against
 * the version they share (VER-21), as the next version with both as parents, and the merged
 * branch is archived (VER-16); main is never archived. When both sides changed the same thing,
 * this branch keeps its slides and the merged branch stays open, so its slides can still be
 * merged in Studio. The push itself is accepted either way.
 */
export async function landPush(
    deps: MergeDeps,
    project: Project,
    landing: Landing & {
        by: string;
        /** Records the merge in the audit log, in the push's transaction. */
        record?: (
            session: ClientSession,
            details: Record<string, string | boolean>
        ) => Promise<void>;
    }
): Promise<Landed> {
    const plain = async (slides?: PushedSlides) => ({
        head: await transaction(deps, (session) => landing.write(session, slides)),
        archived: null
    });
    if (!landing.joined.length) return plain();
    const from = landing.joined[0]!;
    const unmerged = (reason?: string, conflicts = 0) =>
        plain({
            from: landing.joined.map((b) => b.name).join(', '),
            merged: false,
            conflicts,
            archived: false,
            ...(reason ? { reason } : {})
        });
    if (landing.candidate.origin?.pending)
        return unmerged('Choose the starting slides in Versions.');
    if (landing.joined.length !== 1)
        return unmerged('Several branches match this merge. Choose the source in Studio.');
    const source = repository(deps.workspace, deps.storage, project.id, from.key || undefined);
    const target = repository(
        deps.workspace,
        deps.storage,
        project.id,
        landing.branch || undefined
    );
    const [sourceHead, version] = await Promise.all([
        source.head(),
        deps.versions.latest(project.id, from.key)
    ]);
    const archive = !!from.key;
    const stages = project.stages.filter((s) => !s.archivedAt);
    if (
        sourceHead.gitHidden ||
        sourceHead.origin?.pending ||
        sourceHead.dirty ||
        sourceHead.commit !== from.commit ||
        !version ||
        version.sourceCommit !== from.commit ||
        !stages.length ||
        stages.some((s) => !s.headCommitId) ||
        version.snapshots.length !== stages.length
    )
        return unmerged('The source code and formats do not match a saved version.');

    const owned = async (stage: (typeof stages)[number]) => {
        const commits = await deps.commits.findByProjectStage(project.id, stage.id);
        const { main, branches } = workingCopies(commits, stage.headCommitId!);
        const own = landing.branch ? branches.get(landing.branch) : main;
        const other = from.key ? branches.get(from.key) : main;
        return { commits, own, other };
    };
    const changed =
        'The working copies changed or contain unsaved edits. Review both branches in Studio.';
    for (const stage of stages) {
        const { own, other } = await owned(stage);
        for (const copy of [own, other])
            if (!copy?.isMutableHead || !(await deps.flush(copy.id))) return unmerged(changed);
    }
    const copies: { stageId: string; head: string; revision: number; parentId: string | null }[] =
        [];
    const sources: typeof copies = [];
    const plans: Plan[] = [];
    let conflicts = 0;
    const bases = new Set<string>();
    let destinationId: string | undefined;
    for (const stage of stages) {
        const { commits, own, other } = await owned(stage);
        const theirs = version.snapshots.find((s) => s.stageId === stage.id)?.commitId;
        const snapshot = commits.find((c) => c.id === theirs);
        const parent = commits.find((c) => c.id === own?.parentId);
        if (
            !own?.isMutableHead ||
            !other?.isMutableHead ||
            !theirs ||
            other.parentId !== theirs ||
            !snapshot ||
            !matchesSnapshot(version, snapshot) ||
            !parent?.versionId ||
            !own.parentId ||
            !same(snapshot.content.slides, other.content.slides) ||
            !same(parent.content.slides, own.content.slides)
        )
            return unmerged(changed);
        const [destination] = await deps.versions.findByIds([parent.versionId]);
        if (
            !destination ||
            !matchesSnapshot(destination, parent) ||
            destination.sourceCommit !== landing.previous ||
            destination.snapshots.length !== stages.length ||
            (destinationId && destination.id !== destinationId)
        )
            return unmerged('The destination code and formats do not match a saved version.');
        destinationId = destination.id;
        copies.push({
            stageId: stage.id,
            head: own.id,
            revision: own.contentRevision ?? 0,
            parentId: own.parentId
        });
        sources.push({
            stageId: stage.id,
            head: other.id,
            revision: other.contentRevision ?? 0,
            parentId: theirs
        });
        const split = divergence(commits, own.parentId, theirs);
        if (!split.known) return unmerged('No unique shared slide version could be established.');
        if (split.base) bases.add(commits.find((c) => c.id === split.base)?.versionId ?? 'unknown');
        if (!split.ahead) {
            plans.push(unchanged(stage, own));
            continue;
        }

        const base = split.base ? commits.find((c) => c.id === split.base)! : null;
        const result = mergeSlides(
            base?.content.slides ?? null,
            own.content.slides,
            snapshot.content.slides
        );
        conflicts += result.conflicts.length;
        plans.push({
            stage,
            head: own.id,
            mainTip: own.parentId,
            branchTip: theirs,
            main: own.content.slides,
            merged: result.slides
        });
    }
    if (conflicts) return unmerged(undefined, conflicts);
    const config = await settingsPlan(deps, project.id, landing.branch, from.key, bases);
    const [destination] = await deps.versions.findByIds([destinationId!]);
    if (
        !same(destination?.configuration?.value, config.left.value) ||
        !same(version.configuration?.value, config.right.value) ||
        config.conflicts.length
    )
        return unmerged('Program settings have changed. Review them in Studio.');
    const validation = await buildVersion(
        deps,
        target,
        landing.candidate,
        plans.map((p) => ({ slides: p.merged })),
        undefined,
        config.candidate
    );
    if (validation.status !== 'passed')
        return unmerged(
            validation.status === 'failed'
                ? 'The merged presentation failed validation.'
                : 'The merged presentation could not be checked.'
        );

    const slides: PushedSlides = { from: from.name, merged: true, conflicts: 0, archived: archive };
    // Nothing of the merged branch's slides is new here: the push lands as it is, archiving it.
    const merging = config.changed || plans.some((p) => p.branchTip) ? plans : [];
    const message = 'Merged ' + from.name;
    const versionId = deps.versions.newId();
    if (merging.length) await deps.versions.ensureIndexes();
    try {
        const landed = await holding(
            deps,
            [...copies, ...sources].map((c) => c.head),
            async () => {
                const prepared: Awaited<ReturnType<typeof prepareSlides>>[] = [];
                for (const plan of merging)
                    prepared.push(await prepareSlides(deps, plan, project.id));
                return transaction(deps, async (session) => {
                    const head = await landing.write(session, slides);
                    if (
                        !(await source.fenceHead(sourceHead, session)) ||
                        !(await config.stage(session, landing.by)) ||
                        !(await deps.commits.workingSetMatches(
                            session,
                            project.id,
                            project.stages,
                            from.key,
                            sources,
                            true
                        )) ||
                        !(await deps.commits.workingSetMatches(
                            session,
                            project.id,
                            project.stages,
                            landing.branch,
                            copies,
                            true
                        ))
                    )
                        throw new MergeRefused('The working copies changed during the push.');
                    const snapshots = [];
                    for (const p of prepared)
                        snapshots.push({
                            stageId: p.plan.stage.id,
                            commitId: await deps.commits.stageHeadSnapshot(
                                session,
                                p.plan.head,
                                p.revision,
                                {
                                    projectId: project.id,
                                    stageId: p.plan.stage.id,
                                    ...(landing.branch ? { workspaceBranch: landing.branch } : {}),
                                    content: { slides: p.slides },
                                    parentId: p.plan.mainTip,
                                    ...(p.plan.branchTip
                                        ? { mergeParentId: p.plan.branchTip }
                                        : {}),
                                    authorEmail: landing.by,
                                    message,
                                    isAutoSave: false,
                                    isMutableHead: false,
                                    versionId
                                },
                                { canvasCheckpoints: p.checkpoints, canvasIndex: p.index.update }
                            )
                        });
                    // The push is the next version: the pushed code with the merged slides.
                    if (snapshots.length)
                        await deps.versions.stage(session, versionId, {
                            projectId: project.id,
                            branch: landing.branch,
                            kind: 'merge',
                            git: true,
                            message,
                            authorEmail: landing.by,
                            snapshots,
                            configuration: config.candidate,
                            sourceCommit: head.commit || null,
                            build: validation
                        });
                    const archived = archive
                        ? await source
                              .changeRef(
                                  sourceHead,
                                  {
                                      hidden: true,
                                      archive: { reason: 'merged', by: landing.by, at: Date.now() }
                                  },
                                  session
                              )
                              .catch((error) => {
                                  throw error instanceof WorkspaceError
                                      ? new MergeRefused(from.name + ' changed during the push.')
                                      : error;
                              })
                        : null;
                    await landing.record?.(session, {
                        branch: from.key || 'main',
                        event: 'GIT_MERGE_SLIDES_MERGED',
                        merged: true,
                        ...(archive ? { hidden: true } : {})
                    });
                    return { head, archived, prepared };
                });
            }
        );
        const { prepared, ...result } = landed;
        deps.scheduleFigures?.(versionId);
        for (const p of prepared) for (const delta of p.deltas) deps.relay(delta);
        await deps
            .announce({
                project: project.id,
                slides: prepared.map((p) => ({
                    commitId: p.plan.head,
                    revision: p.revision + 1,
                    slides: p.index.slides,
                    changedPrograms: p.changedPrograms
                })),
                code: null
            })
            .catch((error) =>
                console.error('[Push] Could not tell editors about the merged slides', error)
            );
        return result;
    } catch (error) {
        // Someone changed the slides as the push landed: the push lands without them.
        if (error instanceof MergeRefused) return unmerged(changed);
        throw error;
    }
}

function unchanged(
    stage: Plan['stage'],
    own: { id: string; parentId: string | null; content: { slides: Plan['main'] } }
): Plan {
    return {
        stage,
        head: own.id,
        mainTip: own.parentId,
        branchTip: null,
        main: own.content.slides,
        merged: own.content.slides
    };
}
