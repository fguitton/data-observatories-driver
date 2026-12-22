import { createHash } from 'node:crypto';

import type { PublicDoc, VersionsCollection } from '@repo/db/collections';
import type { CommitDocument } from '@repo/db/documents';
import type { ClientSession } from 'mongodb';

import type { ObjectStore } from '~/lib/assetStorage';
import {
    conflictValues,
    type ConflictItem,
    type ReviewChoice,
    type ReviewState
} from '~/lib/mergeReview';
import { checkPrograms, type ProgramInfo } from '~/lib/releaseChecks';
import { mergeSlides, type MergeChoices } from '~/lib/slideMerge';
import { makeScopeLabel, type Layer } from '~/lib/types';
import { divergence, tipOf, type Divergence } from '~/lib/versionGraph';

import { Canvas } from '../yjs/canvas';
import { fingerprint } from '../yjs/canvasFingerprint';
import { editIndex } from '../yjs/slideIndex';
import { divergence as codeDivergence, mergeSource } from './git';
import { openReview, getReview, checkReview, shareReview, reviewState } from './mergeReviews';
import {
    firstSlideContent,
    holding,
    numbers,
    same,
    saveVersion,
    type SavedVersion
} from './saveVersion';
import { CodeUnavailable, repository, WorkspaceError, type Head, type WorkspaceDB } from './store';
import { settingsPlan } from './versionSettings';

type Slides = CommitDocument['content']['slides'];
type Checkpoint = { slideId: string; fingerprint: string; update: string };
type Commit = PublicDoc<CommitDocument>;
type Snapshot = Omit<CommitDocument, '_id' | 'id' | 'createdAt' | 'updatedAt' | '_version'>;
export type CanvasDelta = {
    kind: 'canvas';
    projectId: string;
    commitId: string;
    slideId: string;
    snapshot: false;
    bytes: string;
};
export type Project = {
    id: string;
    stages: { id: string; name: string; headCommitId?: string | null; archivedAt?: unknown }[];
};

/** What merging needs from the rest of Studio, passed in so tests use a real database. */
export type MergeDeps = {
    workspace: WorkspaceDB;
    storage: ObjectStore | null;
    commits: {
        insertBranchWorkingCopy: import('@repo/db/collections').CommitsCollection['insertBranchWorkingCopy'];
        ensureMainHead: import('@repo/db/collections').CommitsCollection['ensureMainHead'];
        workingSetMatches: import('@repo/db/collections').CommitsCollection['workingSetMatches'];
        findByProjectStage(project: string, stage: string): Promise<Commit[]>;
        readCanvasHead(
            id: string
        ): Promise<(Commit & { checkpoints: Checkpoint[]; indexUpdate?: string }) | null>;
        saveHeadSnapshot(
            id: string,
            expected: number,
            snapshot: Snapshot,
            checkpoints?: Checkpoint[]
        ): Promise<string>;
        stageHeadSnapshot(
            session: ClientSession,
            id: string,
            expected: number,
            snapshot: Snapshot,
            extra: {
                canvasCheckpoints?: Checkpoint[];
                canvasIndex?: string;
                canvasHistory?: string;
            }
        ): Promise<string>;
    };
    versions: Pick<
        VersionsCollection,
        | 'mergeSettings'
        | 'configuration'
        | 'ensureIndexes'
        | 'newId'
        | 'stage'
        | 'setBuild'
        | 'findByIds'
        | 'latest'
    >;
    /** Confirms every gateway has stored its open editors' slide edits for a working copy. */
    flush(commitId: string): Promise<boolean>;
    /** Runs a task that rewrites a working copy, serialised with editors' saves. */
    serialize<T>(commitId: string, task: () => Promise<T>): Promise<T>;
    /** Sends a slide's canvas change to the editors that have it open, on every gateway. */
    relay(delta: CanvasDelta): void;
    /** Builds code and returns its programs; throws with the first problem when it fails. */
    build(
        repo: ReturnType<typeof repository>,
        head: Head,
        configuration?: import('@repo/db/documents').VersionDocument['configuration']
    ): Promise<ProgramInfo[]>;
    /**
     * Tells everyone showing main what the merge changed, as a slide or code save does: editors
     * and controllers get the slide list, displays get changed slide programs and the new code.
     */
    scheduleFigures?(id: string): void;
    announce(change: MergeChange): Promise<void>;
};
export type MergeChange = {
    project: string;
    slides: {
        commitId: string;
        revision: number;
        slides: { id: string; name: string; order: number; program?: unknown }[];
        changedPrograms: string[];
    }[];
    code: Head | null;
};

/**
 * One thing both sides changed differently. `key` names it for a choice sent back with the next
 * attempt (VER-22): `slides:<format>:<slide>[/…]` or `code:<path>`.
 */
export type MergeConflict = ConflictItem;

/** A merge refused before applying the result, possibly after saving drafts; `conflicts` lists what both sides changed. */
export class MergeRefused extends WorkspaceError {
    constructor(
        message: string,
        readonly conflicts: MergeConflict[] = [],
        readonly review?: string,
        readonly shared?: ReviewState
    ) {
        super(message, 409);
    }
}

export function workingCopies(commits: Commit[], mainHead: string) {
    const main = commits.find((c) => c.id === mainHead);
    const branches = new Map<string, Commit>();
    for (const c of commits)
        if (c.isMutableHead && c.workspaceBranch) branches.set(c.workspaceBranch, c);
    return { main, branches };
}

/**
 * Each branch against main (VER-18): slide versions in this format on the version graph, and code
 * versions in Git. Archived branches are left out of the code count.
 */
export async function branchDivergence(deps: MergeDeps, project: Project, stageId: string) {
    const stage = project.stages.find((s) => s.id === stageId);
    if (!stage) throw new WorkspaceError('This format no longer exists.', 404);
    const main = repository(deps.workspace, deps.storage, project.id);
    const refs = (await main.refs()).filter((r) => r.key && !r.gitHidden);
    const [commits, mainCode, heads] = await Promise.all([
        deps.commits.findByProjectStage(project.id, stageId),
        main.head(),
        Promise.all(refs.map(async (r) => ({ key: r.key!, head: await main.at(r.key).head() })))
    ]);
    const code = await codeDivergence(main, mainCode, heads);
    const { main: mainHead, branches } = workingCopies(commits, stage.headCommitId ?? '');
    const byId = new Map(commits.map((c) => [c.id, c]));
    const numbered = await numbers(deps, commits);
    return refs.map(({ key }) => {
        const head = branches.get(key!);
        const slides: Divergence | null = head
            ? divergence(commits, tipOf(mainHead), tipOf(head))
            : null;
        const base = slides?.base ? byId.get(slides.base) : undefined;
        return {
            key: key!,
            slides,
            code: code.get(key!) ?? null,
            base: base
                ? {
                      number: numbered.get(base.id) ?? null,
                      releaseNumber: base.releaseNumber ?? null
                  }
                : null
        };
    });
}

/**
 * Saves main as a version before an experiment starts from it, so the experiment starts with
 * main's latest slides (row 5). Returns the version, or null when main had nothing new.
 */
export function saveMainSlides(
    deps: MergeDeps,
    project: Project,
    message: string,
    actor: string
): Promise<SavedVersion | null> {
    return saveVersion(deps, { project, branch: '', actor, message });
}

/**
 * One format of a merge: the receiving working copy (`head`, on main or a pushed branch), its
 * version and slides, the version merged into it, and the result.
 */
export type Plan = {
    stage: Project['stages'][number];
    head: string;
    mainTip: string | null;
    branchTip: string | null;
    main: Slides;
    merged: Slides;
};

/**
 * The receiving working copy with the merged slides, ready to save: canvas records rebuilt for
 * changed slides (and the changes to send to their open editors) and the slide index. A new
 * edit invalidates the checked result.
 */
export async function prepareSlides(
    deps: { commits: Pick<MergeDeps['commits'], 'readCanvasHead'> },
    plan: Plan,
    project: string
) {
    const head = await deps.commits.readCanvasHead(plan.head);
    if (!head?.isMutableHead) throw new MergeRefused('The working copy no longer exists. Reload.');
    if (head.parentId !== plan.mainTip || !same(head.content.slides, plan.main))
        throw new MergeRefused('The slides changed while merging. Reload and try again.');
    const merged = plan.merged;
    const deltas: CanvasDelta[] = [];
    const records = new Map(head.checkpoints.map((c) => [c.slideId, c]));
    const current = new Map(head.content.slides.map((s) => [s.id, s]));
    const checkpoints: Checkpoint[] = [];
    const slides = merged.map((slide) => {
        const stored = current.get(slide.id);
        const record = records.get(slide.id);
        if (stored && same(stored.layers, slide.layers)) {
            if (record) checkpoints.push(record);
            return { ...slide, layers: stored.layers };
        }
        if (!stored) return slide;
        // The slide's canvas as stored, then the merge applied to it as one change.
        const canvas = new Canvas(
            makeScopeLabel(project, plan.head, slide.id),
            stored.layers as unknown as Layer[],
            record?.update
        );
        const bytes: Uint8Array[] = [];
        canvas.onDelta((delta) => bytes.push(delta));
        const next = slide.layers as unknown as Layer[];
        canvas.replace(next);
        const layers = canvas.project(new Map(next.map((l) => [l.numericId, l])));
        checkpoints.push({
            slideId: slide.id,
            update: canvas.checkpoint(),
            fingerprint: fingerprint(layers)
        });
        for (const delta of bytes)
            deltas.push({
                kind: 'canvas',
                projectId: project,
                commitId: plan.head,
                slideId: slide.id,
                snapshot: false,
                bytes: Buffer.from(delta).toString('base64')
            });
        canvas.doc.destroy();
        return { ...slide, layers: layers as unknown as Slides[number]['layers'] };
    });
    const index = editIndex(slides, slides, new Set(), head.indexUpdate);
    return {
        plan,
        revision: head.contentRevision ?? 0,
        slides,
        checkpoints,
        deltas,
        index,
        changedPrograms: slides
            .filter((s) => current.has(s.id) && !same(current.get(s.id)!.program, s.program))
            .map((s) => s.id)
    };
}

/**
 * Merge into main (VER-20): main gets the branch's slides in every format the branch has, and its
 * code, as merge versions; nothing is published. Unsaved slide edits on both sides are saved as
 * versions first. If main has moved since the branch split, slides merge field by field (VER-21)
 * and code merges in Git (VER-23); anything both sides changed differently refuses the merge with
 * the list, and main is untouched, unless `choices` says which side to keep for each (VER-22). The
 * merged code must build and carry every program its slides
 * use (VER-12). The experiment is archived as part of the merge.
 */
export async function mergeIntoMain(
    deps: MergeDeps,
    input: {
        project: Project;
        branch: string;
        expected: { main: number; branch: number };
        actor: string;
        author?: import('./git').StudioAuthor;
        /** Records the merge in the audit log, in the merge's transaction. */
        record?: (session: ClientSession) => Promise<void>;
        /** The side a person chose for each conflict of an earlier attempt, by its key. */
        choices?: MergeChoices;
        manual?: Record<string, string>;
        reviewRevision?: number;
        review?: string;
    }
) {
    const { project, actor } = input;
    const choices = input.choices ?? {};
    const main = repository(deps.workspace, deps.storage, project.id);
    const branch = main.at(input.branch);
    const [mainCode, branchCode] = await Promise.all([main.head(), branch.head()]);
    if (branchCode.origin?.pending)
        throw new MergeRefused(
            'Choose the starting slide version in Versions before merging this experiment.'
        );
    if (!branchCode.version || branchCode.gitHidden)
        throw new WorkspaceError('This experiment is archived or no longer exists. Reload.', 404);
    const name = branchCode.refName ?? 'this experiment';
    if (mainCode.version !== input.expected.main || branchCode.version !== input.expected.branch)
        throw new MergeRefused(
            'Main or ' + name + ' changed since you opened this. Check the changes, then merge.'
        );
    if (mainCode.dirty)
        throw new MergeRefused(
            'Main has code changes that aren’t a version yet. Save a version on main, then merge.'
        );
    if (branchCode.dirty)
        throw new MergeRefused(
            name + ' has code changes that aren’t a version yet. Save a version there, then merge.'
        );

    // Both sides' unsaved edits are saved as versions first, so merging never loses them (Q9).
    const mainCheckpoint = await saveVersion(deps, {
        project,
        branch: '',
        actor,
        expectedCode: mainCode.version,
        message: 'Saved before merging ' + name
    });
    const branchCheckpoint = await saveVersion(deps, {
        project,
        branch: input.branch,
        actor,
        expectedCode: branchCode.version,
        message: 'Saved before merging into main'
    });
    const saved = [mainCheckpoint && 'main', branchCheckpoint && name].filter(Boolean);
    const outcome = saved.length
        ? 'Saved a checkpoint on ' + saved.join(' and ') + '. The merge did not complete.'
        : 'Nothing changed.';
    // Keep the exact inputs to the build, including formats with no slide changes.
    type Copy = { stageId: string; head: string; revision: number; parentId: string | null };
    const mainCopies: Copy[] = [],
        branchCopies: Copy[] = [];
    const conflicts: MergeConflict[] = [];
    const plans: Plan[] = [];
    const unchanged: Plan[] = [];
    const bases = new Set<string>();
    for (const stage of project.stages) {
        if (stage.archivedAt || !stage.headCommitId) continue;
        const commits = await deps.commits.findByProjectStage(project.id, stage.id);
        const byId = new Map(commits.map((c) => [c.id, c]));
        const { main: current, branches } = workingCopies(commits, stage.headCommitId);
        function capture(row: Commit | undefined): Copy {
            const parent = row?.parentId ? byId.get(row.parentId) : null;
            if (!row?.isMutableHead || !parent || !same(parent.content.slides, row.content.slides))
                throw new MergeRefused('The working copies changed. Reload before merging.');
            return {
                stageId: stage.id,
                head: row.id,
                revision: row.contentRevision ?? 0,
                parentId: parent.id
            };
        }
        const copy = capture(current);
        mainCopies.push(copy);
        const { head, parentId: mainTip } = copy;
        const mainSlides = byId.get(mainTip!)!.content.slides;
        const own = branches.get(input.branch);
        const experiment = own ? capture(own) : null;
        if (experiment) branchCopies.push(experiment);
        const branchTip = experiment?.parentId ?? null;
        const split = branchTip ? divergence(commits, mainTip, branchTip) : null;
        const empty = own?.emptyFormatSlide;
        if (
            split &&
            !split.known &&
            empty &&
            branchTip &&
            divergence(commits, branchTip, branchTip).known &&
            divergence(commits, mainTip, mainTip).known
        ) {
            const right = byId.get(branchTip)!.content.slides;
            const key = 'slides:' + stage.id + ':new-format';
            const untouched = same(right, firstSlideContent(empty).slides);
            if (!untouched && !choices[key])
                conflicts.push({
                    key,
                    what:
                        stage.name +
                        ' was added after the experiment started. Choose which slides to keep.',
                    values: conflictValues(undefined, mainSlides, right)
                });
            const merged = !untouched && choices[key] === 'branch' ? right : mainSlides;
            (untouched ? unchanged : plans).push({
                stage,
                head,
                mainTip,
                branchTip: untouched ? null : branchTip,
                main: mainSlides,
                merged
            });
            continue;
        }
        if (split && !split.known)
            throw new MergeRefused(
                'The slides in ' +
                    stage.name +
                    ' have no unique shared version. Review their history before merging.'
            );
        const baseVersion = split?.base ? byId.get(split.base)?.versionId : undefined;
        if (split?.base) bases.add(baseVersion ?? 'unknown');
        if (!split?.ahead) {
            unchanged.push({
                stage,
                head,
                mainTip,
                branchTip: null,
                main: mainSlides,
                merged: mainSlides
            });
            continue;
        }

        const branchSlides = byId.get(branchTip!)!.content.slides;
        const prefix = 'slides:' + stage.id + ':';
        const result = split.behind
            ? mergeSlides(
                  split.base ? byId.get(split.base)!.content.slides : null,
                  mainSlides,
                  branchSlides,
                  Object.fromEntries(
                      Object.entries(choices)
                          .filter(([key]) => key.startsWith(prefix))
                          .map(([key, side]) => [key.slice(prefix.length), side])
                  )
              )
            : { slides: branchSlides, conflicts: [] };
        for (const c of result.conflicts)
            conflicts.push({
                key: prefix + c.key,
                values: c.values,
                what: stage.name + ', slide “' + c.slideName + '”: ' + c.what
            });
        plans.push({
            stage,
            head,
            mainTip,
            branchTip: branchTip!,
            main: mainSlides,
            merged: result.slides
        });
    }
    const config = await settingsPlan(deps, project.id, '', input.branch, bases, choices);
    conflicts.push(...config.conflicts);
    // A conflict decision belongs to one review, even across gateway changes.
    // Slide-only saves need not advance either Git ref.
    const inputs = JSON.stringify([
        project.id,
        input.branch,
        mainCode.version,
        mainCode.commit,
        branchCode.version,
        branchCode.commit,
        config.left,
        config.right,
        mainCopies,
        branchCopies
    ]);
    const review = createHash('sha256').update(inputs).digest('hex');
    const selected: ReviewChoice[] = [
        ...Object.entries(choices).map(([key, side]) => ({ key, side })),
        ...Object.entries(input.manual ?? {}).map(([key, text]) => ({ key, text }))
    ];
    if ((input.review || selected.length) && review !== input.review)
        throw new MergeRefused(
            'The slides or code changed during review. Keep your choices for comparison and start a new review. ' +
                outcome
        );
    const prior = input.review
        ? await getReview(deps.workspace, review, project.id, input.branch)
        : null;
    if (prior) checkReview(prior, input.reviewRevision ?? 0, selected);
    const versionId = deps.versions.newId();
    const source = await mergeSource(
        main,
        mainCode,
        branchCode,
        'Merge ' + name + ' into main',
        Object.fromEntries(
            Object.entries(choices)
                .filter(([key]) => key.startsWith('code:'))
                .map(([key, side]) => [key.slice('code:'.length), side])
        ),
        { ...(input.author ?? { id: actor }), versionId },
        Object.fromEntries(
            Object.entries(input.manual ?? {}).map(([key, value]) => [key.slice(5), value])
        )
    );
    if (source.kind === 'conflict')
        for (const path of source.paths)
            conflicts.push({
                key: 'code:' + path,
                what: path + ': changed on both sides',
                file: source.files.get(path)
            });
    if (conflicts.length)
        throw new MergeRefused(
            conflicts.length === 1
                ? '1 conflict with main. ' + outcome
                : conflicts.length + ' conflicts with main. ' + outcome,
            conflicts,
            review,
            reviewState(
                await openReview(
                    deps.workspace,
                    review,
                    project.id,
                    input.branch,
                    actor,
                    inputs,
                    conflicts
                )
            )
        );
    if (!plans.length && !config.changed && source.kind === 'in-main')
        throw new MergeRefused(name + ' has nothing main doesn’t have. Archive it instead.');

    // The merged code must build, and have every program the merged slides use (VER-12).
    const code =
        source.kind === 'fast-forward' || source.kind === 'merge'
            ? { ...mainCode, commit: source.commit, pack: source.pack, files: source.files }
            : mainCode;
    // Project code is shared by every format, including those never opened
    // on the experiment. A code change also needs a complete saved slide set.
    plans.push(...unchanged);
    let programs: ProgramInfo[] = [];
    if (code.commit) {
        try {
            programs = await deps.build(main, code, config.candidate);
        } catch (error) {
            if (error instanceof CodeUnavailable)
                throw new MergeRefused(
                    'This Vizzy server can’t run code, so it can’t check that the merged code builds. ' +
                        outcome
                );
            if (error instanceof WorkspaceError && error.status === 503)
                throw new MergeRefused(
                    'Couldn’t check that the merged code builds: ' +
                        error.message.replace(/\.?$/, '.') +
                        ' ' +
                        outcome +
                        ' Try again.'
                );
            // A build error is the author's to fix. Any other failure stays in the server log.
            if (!(error instanceof WorkspaceError)) {
                console.error('[Merge] Could not check the merged code', error);
                throw new MergeRefused(
                    'Couldn’t check that the merged code builds. ' + outcome + ' Try again.'
                );
            }
            throw new MergeRefused(
                (saved.length
                    ? outcome + ' The merged code doesn’t build. '
                    : 'The merged code doesn’t build, so nothing changed: ') +
                    error.message +
                    ' Fix it on ' +
                    name +
                    ', then merge.'
            );
        }
    }
    for (const plan of plans)
        try {
            checkPrograms({ slides: plan.merged }, programs);
        } catch (error) {
            throw new MergeRefused(
                plan.stage.name + ': ' + (error as Error).message + ' ' + outcome
            );
        }

    // Everything main gets lands in one transaction: the merged slides in every format, the
    // merged code, the record of who merged, and the experiment archived. A failure anywhere
    // leaves main and the experiment as they were.

    const { ids, moved, prepared } = await holding(
        deps,
        [...mainCopies, ...branchCopies].map((p) => p.head),
        async () => {
            const prepared: Awaited<ReturnType<typeof prepareSlides>>[] = [];
            for (const plan of plans) prepared.push(await prepareSlides(deps, plan, project.id));
            return deps.workspace.client.withSession((session) =>
                session.withTransaction(
                    async () => {
                        await main.assertHead(mainCode, session);
                        await branch.assertHead(branchCode, session);
                        if (!(await config.stage(session, actor)))
                            throw new MergeRefused(
                                'Program settings changed. Review both branches before merging.'
                            );
                        if (
                            !(await deps.commits.workingSetMatches(
                                session,
                                project.id,
                                project.stages,
                                '',
                                mainCopies,
                                true
                            )) ||
                            !(await deps.commits.workingSetMatches(
                                session,
                                project.id,
                                project.stages,
                                input.branch,
                                branchCopies,
                                true
                            ))
                        )
                            throw new MergeRefused(
                                'The working copies changed. Reload before merging.'
                            );
                        const ids: string[] = [];
                        for (const p of prepared)
                            ids.push(
                                await deps.commits.stageHeadSnapshot(
                                    session,
                                    p.plan.head,
                                    p.revision,
                                    {
                                        projectId: project.id,
                                        stageId: p.plan.stage.id,
                                        content: { slides: p.slides },
                                        parentId: p.plan.mainTip,
                                        ...(p.plan.branchTip
                                            ? { mergeParentId: p.plan.branchTip }
                                            : {}),
                                        authorEmail: actor,
                                        message: 'Merged ' + name,
                                        isAutoSave: false,
                                        isMutableHead: false,
                                        versionId
                                    },
                                    {
                                        canvasCheckpoints: p.checkpoints,
                                        canvasIndex: p.index.update
                                    }
                                )
                            );
                        const moved =
                            source.kind === 'fast-forward' || source.kind === 'merge'
                                ? await main.stage(
                                      mainCode,
                                      {
                                          commit: source.commit,
                                          pack: source.pack,
                                          files: source.files,
                                          moves: source.moves,
                                          dirty: false
                                      },
                                      session,
                                      { by: actor, merged: name }
                                  )
                                : null;
                        // Merged experiments are archived, not deleted (decision 15), whoever
                        // merged; Show archived brings them back.
                        await branch.changeRef(
                            branchCode,
                            {
                                hidden: true,
                                archive: { reason: 'merged', by: actor, at: Date.now() }
                            },
                            session
                        );
                        // The merge is the next version on main, slides and code together.
                        await deps.versions.stage(session, versionId, {
                            projectId: project.id,
                            branch: '',
                            kind: 'merge',
                            git: !!moved,
                            message: 'Merged ' + name,
                            authorEmail: actor,
                            snapshots: prepared.map((p, i) => ({
                                stageId: p.plan.stage.id,
                                commitId: ids[i]!
                            })),
                            configuration: config.candidate,
                            sourceCommit: (moved ?? mainCode).commit || null,
                            build: { status: 'passed' }
                        });
                        if (prior)
                            await shareReview(
                                deps.workspace,
                                prior,
                                input.reviewRevision ?? 0,
                                actor,
                                selected,
                                session,
                                versionId
                            );
                        await input.record?.(session);
                        return { ids, moved, prepared };
                    },
                    { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }
                )
            );
        }
    );
    for (const p of prepared) for (const delta of p.deltas) deps.relay(delta);
    deps.scheduleFigures?.(versionId);
    await deps
        .announce({
            project: project.id,
            slides: prepared.map((p) => ({
                commitId: p.plan.head,
                revision: p.revision + 1,
                slides: p.index.slides,
                changedPrograms: p.changedPrograms
            })),
            code: moved
        })
        .catch((error) => console.error('[Merge] Could not tell displays about the merge', error));
    const versions = [];
    for (const [i, plan] of plans.entries()) {
        const number = await numbers(
            deps,
            await deps.commits.findByProjectStage(project.id, plan.stage.id)
        );
        versions.push({ stage: plan.stage.id, id: ids[i]!, number: number.get(ids[i]!) ?? null });
    }
    return { name, versions, code: moved ? source.kind : null, head: moved };
}
