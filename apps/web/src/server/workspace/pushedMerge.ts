import type { PublicDoc } from '@repo/db/collections';
import type { VersionDocument } from '@repo/db/documents';
import type { ClientSession } from 'mongodb';

import { mergeSlides } from '~/lib/slideMerge';
import { divergence } from '~/lib/versionGraph';

import type { JoinedBranch, Landing } from './git';
import {
    MergeRefused,
    prepareSlides,
    workingCopies,
    type MergeDeps,
    type Plan,
    type Project
} from './mergeIntoMain';
import { buildVersion, holding } from './saveVersion';
import { repository, WorkspaceError, type Head, type PushedSlides } from './store';

type Session<T> = (session: ClientSession) => Promise<T>;

function transaction<T>(deps: MergeDeps, work: Session<T>) {
    return deps.workspace.client.withSession((session) =>
        session.withTransaction(() => work(session), {
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' }
        })
    );
}

/**
 * The branch a push merged in Git whose slides come along (VER-60): of the open branches at a
 * merge commit's other parent, the one saved most recently. A branch with no version has no
 * slides to merge.
 */
async function mergedBranch(deps: MergeDeps, project: string, joined: JoinedBranch[]) {
    let found: (JoinedBranch & { version: PublicDoc<VersionDocument> }) | null = null;
    for (const branch of joined) {
        const version = await deps.versions.latest(project, branch.key);
        if (version && (!found || version.createdAt > found.version.createdAt))
            found = { ...branch, version };
    }
    return found;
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
    const from = await mergedBranch(deps, project.id, landing.joined);
    if (!from) return plain();
    const source = repository(deps.workspace, deps.storage, project.id, from.key || undefined);
    const sourceHead = await source.head();
    if (sourceHead.gitHidden || sourceHead.commit !== from.commit) return plain();
    const archive = !!from.key;
    const unmerged = (conflicts: number) =>
        plain({ from: from.name, merged: false, conflicts, archived: false });

    // The receiving branch's working copies, with every open editor's edits stored first.
    const stages = project.stages.filter((s) => !s.archivedAt && s.headCommitId);
    const owned = async (stage: (typeof stages)[number]) => {
        const commits = await deps.commits.findByProjectStage(project.id, stage.id);
        const { main, branches } = workingCopies(commits, stage.headCommitId!);
        const own = landing.branch ? branches.get(landing.branch) : main;
        return { commits, own: own?.isMutableHead ? own : undefined };
    };
    for (const stage of stages) {
        const { own } = await owned(stage);
        if (own && !(await deps.flush(own.id))) return unmerged(0);
    }
    const copies: { stageId: string; head: string; revision: number; parentId: string | null }[] =
        [];
    const plans: Plan[] = [];
    let conflicts = 0,
        joinable = true;
    for (const stage of stages) {
        const { commits, own } = await owned(stage);
        const theirs = from.version.snapshots.find((s) => s.stageId === stage.id)?.commitId;
        if (own)
            copies.push({
                stageId: stage.id,
                head: own.id,
                revision: own.contentRevision ?? 0,
                parentId: own.parentId ?? null
            });
        if (!theirs) {
            if (own) plans.push(unchanged(stage, own));
            continue;
        }
        if (!own?.parentId) {
            joinable = false;
            continue;
        }
        const split = divergence(commits, own.parentId, theirs);
        if (!split.ahead) {
            plans.push(unchanged(stage, own));
            continue;
        }
        if (!split.known) {
            joinable = false;
            continue;
        }
        const base = split.base ? commits.find((c) => c.id === split.base)! : null;
        const result = mergeSlides(
            base?.content.slides ?? null,
            own.content.slides,
            commits.find((c) => c.id === theirs)!.content.slides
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
    if (conflicts || !joinable) return unmerged(conflicts);

    const slides: PushedSlides = { from: from.name, merged: true, conflicts: 0, archived: archive };
    // Nothing of the merged branch's slides is new here: the push lands as it is, archiving it.
    const merging = plans.some((p) => p.branchTip) ? plans : [];
    const message = 'Merged ' + from.name;
    const versionId = deps.versions.newId();
    if (merging.length) await deps.versions.ensureIndexes();
    try {
        const landed = await holding(
            deps,
            copies.map((c) => c.head),
            async () => {
                const prepared: Awaited<ReturnType<typeof prepareSlides>>[] = [];
                for (const plan of merging)
                    prepared.push(await prepareSlides(deps, plan, project.id));
                return transaction(deps, async (session) => {
                    const head = await landing.write(session, slides);
                    if (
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
                            sourceCommit: head.commit || null,
                            build: { status: 'pending' }
                        });
                    const archived = archive
                        ? await source
                              .changeRef(sourceHead, { hidden: true }, session)
                              .catch((error) => {
                                  throw error instanceof WorkspaceError
                                      ? new MergeRefused(from.name + ' changed during the push.')
                                      : error;
                              })
                        : null;
                    await landing.record?.(session, {
                        branch: from.key || 'main',
                        merged: true,
                        ...(archive ? { hidden: true } : {})
                    });
                    return { head, archived, prepared };
                });
            }
        );
        const { prepared, ...result } = landed;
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
        if (prepared.length) {
            const repo = repository(
                deps.workspace,
                deps.storage,
                project.id,
                landing.branch || undefined
            );
            const build = await buildVersion(
                deps,
                repo,
                result.head,
                prepared.map((p) => ({ slides: p.slides }))
            );
            await deps.versions.setBuild(versionId, build);
        }
        return result;
    } catch (error) {
        // Someone changed the slides as the push landed: the push lands without them.
        if (error instanceof MergeRefused) return unmerged(0);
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
