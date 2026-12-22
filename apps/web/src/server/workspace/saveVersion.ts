import { matchesSnapshot, type PublicDoc } from '@repo/db/collections';
import type { CommitDocument, VersionBuild, VersionDocument } from '@repo/db/documents';
import type { ClientSession } from 'mongodb';

import { checkPrograms, type ProgramInfo, type StageContent } from '~/lib/releaseChecks';
import type { GraphNode } from '~/lib/versionGraph';

import { codeAt, prepareCommit } from './git';
import type { MergeDeps, Project } from './mergeIntoMain';
import { digest, CodeUnavailable, repository, WorkspaceError, type Head } from './store';

type Commit = PublicDoc<CommitDocument>;

export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export const saved = (c: GraphNode) => !c.isMutableHead && !c.isAutoSave;

/** Permanent numbers belong to the project. Unpaired snapshots retain their historical labels. */
export async function numbers(deps: MergeDeps, commits: Commit[]) {
    const rows = commits
        .filter(saved)
        .sort((a, b) => Number(a.createdAt) - Number(b.createdAt) || a.id.localeCompare(b.id));
    const versions = await deps.versions.findByIds([
        ...new Set(rows.flatMap((c) => (c.versionId ? [c.versionId] : [])))
    ]);
    const lookup = new Map(versions.map((v) => [v.id, v.number]));
    return new Map(rows.map((c, i) => [c.id, c.versionId ? lookup.get(c.versionId) : i + 1]));
}

/** Runs `task` while holding every working copy's save queue, in one order to avoid deadlock. */
export function holding<T>(
    deps: Pick<MergeDeps, 'serialize'>,
    ids: string[],
    task: () => Promise<T>
): Promise<T> {
    const [first, ...rest] = [...new Set(ids)].sort();
    return first ? deps.serialize(first, () => holding(deps, rest, task)) : task();
}

export class SourceDecisionRequired extends WorkspaceError {
    constructor(readonly decision: { token: string; commit: string | null; dirty: boolean }) {
        super(
            'Source not recorded for these historical slides. Review the source in Save version before continuing.',
            409
        );
    }
}

/** *Save version* found nothing new on the branch since its last version. */
export class NoChanges extends WorkspaceError {
    readonly author: string | null;
    readonly at: number | null;
    constructor(version?: Pick<VersionDocument, 'number' | 'authorEmail' | 'createdAt'>) {
        super(
            version?.number
                ? 'No changes since version ' + version.number + '.'
                : 'No changes since the last version.',
            409
        );
        this.author = version?.authorEmail ?? null;
        this.at = version?.createdAt ?? null;
    }
}

export function firstSlideContent(id: string = crypto.randomUUID()): CommitDocument['content'] {
    return { slides: [{ id, order: 0, name: 'Slide 1', layers: [] }] };
}

/** A format added after the fork has no shared slides yet. Record that fact explicitly. */
export function experimentStart(start?: Pick<Commit, 'id' | 'content'> | null) {
    if (start) return { parentId: start.id, content: start.content };
    const emptyFormatSlide = crypto.randomUUID();
    return { parentId: null, emptyFormatSlide, content: firstSlideContent(emptyFormatSlide) };
}

async function workingCopies(
    deps: MergeDeps,
    project: Project,
    branch: string,
    actor?: string,
    code?: Head
) {
    const found: { stageId: string; head: string }[] = [];
    const basis = code?.origin?.baseVersion;
    const base = basis ? (await deps.versions.findByIds([basis]))[0] : undefined;
    if (basis && base?.projectId !== project.id)
        throw new WorkspaceError('The starting version is missing.', 409);
    for (const stage of project.stages) {
        if (stage.archivedAt) continue;
        if (!branch) {
            if (actor)
                stage.headCommitId = (
                    await deps.commits.ensureMainHead(
                        project.id,
                        stage.id,
                        stage.headCommitId ?? null,
                        actor,
                        stage.headCommitId ? undefined : firstSlideContent()
                    )
                ).id;
            if (stage.headCommitId) found.push({ stageId: stage.id, head: stage.headCommitId });
            continue;
        }
        const commits = await deps.commits.findByProjectStage(project.id, stage.id);
        let own = commits.find((c) => c.isMutableHead && c.workspaceBranch === branch);
        if (!own && actor) {
            const link = base?.snapshots.find((l) => l.stageId === stage.id);
            const start =
                link &&
                commits.find((c) => c.id === link.commitId && saved(c) && c.versionId === basis);
            if (link && !start)
                throw new WorkspaceError(
                    'The starting format is missing. Check the version history.',
                    409
                );
            own = (
                await deps.commits.insertBranchWorkingCopy(
                    {
                        projectId: project.id,
                        workspaceBranch: branch,
                        stageId: stage.id,
                        authorEmail: actor,
                        message: 'HEAD',
                        isAutoSave: false,
                        isMutableHead: true,
                        ...experimentStart(start)
                    },
                    true
                )
            ).commit;
        }
        if (own) found.push({ stageId: stage.id, head: own.id });
    }
    return found;
}

/** How the slides build against these programs: a slide-only version has none. */
export function canvasBuild(slides: StageContent[], programs: ProgramInfo[] = []): VersionBuild {
    try {
        for (const content of slides) checkPrograms(content, programs);
        return { status: 'passed' };
    } catch (error) {
        return { status: 'failed', error: (error as Error).message.slice(0, 600) };
    }
}

/**
 * How a version's code and slides build (VER-12): the code at the version's commit, then every
 * format's slides against the programs it gives. A compile error or a slide that names a missing
 * program fails the build. A build that could not run at all (Git busy) stays pending.
 */
export async function buildVersion(
    deps: MergeDeps,
    repo: ReturnType<typeof repository>,
    code: Head,
    slides: StageContent[],
    /** Told why the build couldn't run, when it stays pending. */
    pending?: (error: WorkspaceError) => void,
    configuration?: VersionDocument['configuration']
): Promise<VersionBuild> {
    let programs: ProgramInfo[];
    try {
        programs = code.commit ? await deps.build(repo, code, configuration) : [];
    } catch (error) {
        if (error instanceof WorkspaceError && error.status === 503) {
            pending?.(error);
            console.warn('[Versions] Could not build a saved version', error.message);
            return { status: 'pending' };
        }
        // A build error is the author's to fix. Any other failure stays in the server log.
        if (error instanceof WorkspaceError)
            return { status: 'failed', error: error.message.slice(0, 600) };
        console.error('[Versions] Could not build a saved version', error);
        return { status: 'failed', error: 'Couldn’t build this version. Try again.' };
    }
    return canvasBuild(slides, programs);
}

/**
 * A version's build, building it now when it is still pending (VER-12): Publish builds a version
 * with code that couldn't be built when it was saved, and waits for it. Retry older interrupted slide-only saves with an empty
 * program catalogue. Stays pending when the code still can't run here.
 */
export async function ensureBuilt(
    deps: MergeDeps,
    repo: ReturnType<typeof repository>,
    version: Pick<VersionDocument, 'id' | 'sourceCommit' | 'build' | 'configuration'>,
    slides: StageContent[],
    pending?: (error: WorkspaceError) => void
): Promise<VersionBuild> {
    if (version.build.status !== 'pending') return version.build;
    if (!version.sourceCommit) return deps.versions.setBuild(version.id, canvasBuild(slides));
    const build = await buildVersion(
        deps,
        repo,
        await codeAt(repo, version.sourceCommit),
        slides,
        pending,
        version.configuration
    );
    return deps.versions.setBuild(version.id, build);
}

/**
 * Why Publish can't build a version with code now: this server can't run code at all, or the
 * build couldn't run at the moment. Either way nothing is published.
 */
export function unbuilt(name: string, reason?: WorkspaceError) {
    if (reason instanceof CodeUnavailable)
        return (
            'This Vizzy server can’t run code, so it can’t build ' +
            name +
            '. A version with code is published only after its code builds. Nothing was published.'
        );
    return (
        'Couldn’t build ' +
        name +
        ' right now' +
        (reason ? ': ' + reason.message.replace(/\.?$/, '.') : '.') +
        ' Nothing was published. Try again.'
    );
}

export type SavedVersion = {
    id: string;
    git: boolean;
    sourceCommit: string | null;
    snapshots: { stageId: string; commitId: string }[];
    build: VersionBuild;
    /** The code head after the save, when the save made a Git commit. */
    code: Head | null;
};

/**
 * *Save version* (VER-01, VER-07): everything on a branch as one version, the slides of every
 * format and the code, after every gateway has stored its open editors' edits. Unsaved code edits
 * become a Git commit on the branch; slides alone are a version on the commit the branch is on,
 * so developers never have to pull for a slide change (decision 2). The commit, the slide
 * snapshots and the version land in one transaction. Returns null when nothing changed since the
 * branch's last version.
 */
export async function saveVersion(
    deps: MergeDeps,
    input: {
        project: Project;
        /** The workspace branch key; '' is main. */
        branch: string;
        actor: string;
        author?: import('./git').StudioAuthor;
        message: string;
        expectedHead?: string;
        sourceDecision?: string;
        expectedCode?: number;
        reportUnchanged?: boolean;
        /** Records the save in the audit log, in the save's transaction. */
        record?: (session: ClientSession) => Promise<void>;
    }
): Promise<SavedVersion | null> {
    const { project, branch, actor } = input;
    const message = input.message.trim() || 'Saved in Studio';
    if (message.length > 500) throw new WorkspaceError('Keep the note under 500 characters.');
    await deps.versions.ensureIndexes();
    const repo = repository(deps.workspace, deps.storage, project.id, branch || undefined);
    const code = await repo.head();
    if (input.expectedCode !== undefined && (code.version !== input.expectedCode || code.dirty))
        throw new WorkspaceError('Code changed before branching. Reload and try again.', 409);
    if (code.origin?.pending)
        throw new WorkspaceError(
            'Choose the starting slide version in Versions before saving this experiment.',
            409
        );
    if (branch && (!code.version || code.gitHidden))
        throw new WorkspaceError('This experiment is archived or no longer exists. Reload.', 409);
    const copies = await workingCopies(deps, project, branch, actor, code);
    if (input.expectedHead && !copies.some((c) => c.head === input.expectedHead))
        throw new WorkspaceError(
            'This draft no longer belongs to the selected branch. Reload before saving.',
            409
        );
    for (const { head } of copies)
        if (!(await deps.flush(head)))
            throw new WorkspaceError(
                'Couldn’t confirm everyone’s latest slide edits. Try again.',
                409
            );
    // The Git objects are written before the transaction; only the head moves inside it.
    const configuration = await deps.versions.configuration(project.id, branch);
    const id = deps.versions.newId();
    const commit = code.dirty
        ? await prepareCommit(repo, code, message, {
              ...(input.author ?? { id: actor }),
              versionId: id
          })
        : null;

    const result = await holding(
        deps,
        copies.map((c) => c.head),
        async () => {
            const heads: {
                stageId: string;
                head: string;
                row: NonNullable<Awaited<ReturnType<MergeDeps['commits']['readCanvasHead']>>>;
                changed: boolean;
            }[] = [];
            const parents: Commit[] = [];
            const unmatched: string[] = [];
            for (const copy of copies) {
                const head = await deps.commits.readCanvasHead(copy.head);
                if (!head?.isMutableHead)
                    throw new WorkspaceError('This working copy no longer exists. Reload.', 409);
                const parent = (
                    await deps.commits.findByProjectStage(project.id, copy.stageId)
                ).find((c) => c.id === head.parentId);
                if (head.parentId && !parent)
                    throw new WorkspaceError(
                        'The previous snapshot is missing. Check the version history.',
                        409
                    );
                if (
                    parent &&
                    (!parent.versionId || parent.sourceNotRecorded) &&
                    !(code.origin?.snapshot === parent.id && code.origin.pinnedSource)
                )
                    unmatched.push(parent.id);
                // A working copy whose saved snapshot predates version records is saved as a
                // version, so it can be published.
                const changed =
                    !parent ||
                    !saved(parent) ||
                    !parent.versionId ||
                    parent.sourceNotRecorded ||
                    !same(parent.content.slides, head.content.slides);
                if (parent?.versionId) parents.push(parent);
                heads.push({ ...copy, row: head, changed });
            }
            if (unmatched.length) {
                const token = digest(
                    JSON.stringify([
                        project.id,
                        branch,
                        unmatched.sort(),
                        code.version,
                        code.commit,
                        code.files,
                        configuration.version
                    ])
                );
                if (input.sourceDecision !== token)
                    throw new SourceDecisionRequired({
                        token,
                        commit: code.commit || null,
                        dirty: !!code.dirty
                    });
            }
            const sourceCommit = commit?.commit ?? (code.commit || null);
            // Legacy and unresolved pushes can still be ahead of the last paired version.
            const versions = await deps.versions.findByIds(parents.map((p) => p.versionId!));
            if (parents.some((parent) => !versions.some((v) => matchesSnapshot(v, parent))))
                throw new WorkspaceError(
                    'A saved snapshot has a broken version link. Ask an administrator to check the version history.',
                    409
                );
            const codeMoved = versions.some((v) => v.sourceCommit !== sourceCommit);
            const settingsMoved = versions.some(
                (v) => !same(v.configuration?.value, configuration.value)
            );
            const formatChange =
                versions.length > 1 || versions.some((v) => v.snapshots.length !== heads.length);
            const unchanged =
                !commit &&
                !codeMoved &&
                !settingsMoved &&
                !formatChange &&
                !heads.some((h) => h.changed);
            const slides = heads.map((h) => h.row.content);
            const initial: VersionBuild = sourceCommit
                ? { status: 'pending' }
                : canvasBuild(slides);

            return deps.workspace.client.withSession((session) =>
                session.withTransaction(
                    async () => {
                        await repo.assertHead(code, session);
                        if (
                            !(await deps.commits.workingSetMatches(
                                session,
                                project.id,
                                project.stages,
                                branch,
                                heads.map((h) => ({
                                    stageId: h.stageId,
                                    head: h.head,
                                    revision: h.row.contentRevision ?? 0,
                                    parentId: h.row.parentId ?? null
                                })),
                                true
                            ))
                        )
                            throw new WorkspaceError(
                                'The working copies changed. Reload and save again.',
                                409
                            );
                        if (unchanged) {
                            // Report the version that was compared, even if the branch advances
                            // immediately afterwards. Never scan every snapshot to label a no-op.
                            if (
                                !same(
                                    configuration,
                                    await deps.versions.configuration(project.id, branch, session)
                                )
                            )
                                throw new WorkspaceError(
                                    'Program settings changed. Review the changes and try again.',
                                    409
                                );
                            if (input.reportUnchanged) throw new NoChanges(versions[0]);
                            return null;
                        }
                        const moved = commit
                            ? await repo.stage(code, commit, session, { by: actor })
                            : null;
                        const snapshots = [];
                        for (const h of heads)
                            snapshots.push({
                                stageId: h.stageId,
                                commitId: await deps.commits.stageHeadSnapshot(
                                    session,
                                    h.head,
                                    h.row.contentRevision ?? 0,
                                    {
                                        projectId: project.id,
                                        stageId: h.stageId,
                                        ...(branch ? { workspaceBranch: branch } : {}),
                                        parentId: h.row.parentId ?? null,
                                        authorEmail: actor,
                                        message,
                                        content: h.row.content,
                                        isAutoSave: false,
                                        isMutableHead: false,
                                        versionId: id
                                    },
                                    {}
                                )
                            });
                        await deps.versions.stage(session, id, {
                            projectId: project.id,
                            branch,
                            kind: 'save',
                            git: !!commit,
                            message,
                            authorEmail: actor,
                            snapshots,
                            sourceCommit,
                            configuration,
                            build: initial
                        });
                        await input.record?.(session);
                        return {
                            id,
                            git: !!commit,
                            sourceCommit,
                            snapshots,
                            code: moved,
                            slides,
                            build: initial
                        };
                    },
                    { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }
                )
            );
        }
    );
    if (!result) return null;
    const { slides, ...version } = result;
    deps.scheduleFigures?.(version.id);
    if (!version.sourceCommit) return version;
    const resultBuild = await buildVersion(
        deps,
        repo,
        version.code ?? code,
        slides,
        undefined,
        configuration
    );
    return { ...version, build: await deps.versions.setBuild(version.id, resultBuild) };
}
