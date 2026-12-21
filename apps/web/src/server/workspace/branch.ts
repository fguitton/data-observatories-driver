import { versionSlides, type PublicDoc } from '@repo/db/collections';
import { saveWorkspaceSettings } from '@repo/db/config';
import type { CommitDocument } from '@repo/db/documents';

import { objectStore } from '~/lib/assetStorage';
import { collections, dbCol } from '~/server/collections';

import { forkSource } from './git';
import { readBundle } from './runs';
import { experimentStart } from './saveVersion';
import { repository, WorkspaceError } from './store';

/** Create the ref, settings and all saved format bases together. No working tree is a fallback. */
export async function branchWorkspace(
    snapshot: PublicDoc<CommitDocument>,
    formats: Set<string>,
    name: string,
    authorEmail: string,
    automatic = false
) {
    const { projectId: project, id: commit, workspaceBranch: from, versionId } = snapshot;
    const db = collections.workspace;
    const source = repository(db, objectStore(), project, from);
    const pinned = await db.releases.findOne({ _id: commit });
    const version = versionId ? await dbCol.versions.findById(versionId) : null;
    const contents = version
        ? await versionSlides(dbCol.commits, version, snapshot)
        : [snapshot.content];
    if ((versionId && !version) || !contents || !formats.has(snapshot.stageId))
        throw new WorkspaceError(
            'This saved version is missing a format or has a broken link.',
            409
        );
    if (
        pinned &&
        (pinned.project !== project ||
            pinned.stage !== snapshot.stageId ||
            (version && version.sourceCommit !== pinned.source))
    )
        throw new WorkspaceError('The release does not match the saved version.', 409);
    const base = pinned ?? (version?.sourceCommit ? { source: version.sourceCommit } : null);
    const config = pinned
        ? await readBundle(source, pinned.artifact)
        : (version?.configuration?.value ?? null);
    const links = version?.snapshots ?? [{ commitId: commit, stageId: snapshot.stageId }];
    let headId = '';
    const created = await forkSource(
        source,
        name,
        base,
        async (key, session) => {
            if (
                config &&
                !(await saveWorkspaceSettings(
                    project + ':' + key,
                    {
                        sdk: config.sdk,
                        ...(config.library ? { library: config.library } : {}),
                        ...(config.services ? { services: config.services } : {}),
                        ...(config.boundTasks ? { boundTasks: config.boundTasks } : {}),
                        schedules: config.schedules
                    },
                    0,
                    'presentation-fork',
                    session
                ))
            )
                throw new WorkspaceError('Could not save experiment settings.', 409);
            for (const [i, link] of links.entries()) {
                if (!formats.has(link.stageId)) continue;
                const head = await dbCol.commits.insert(
                    {
                        workspaceBranch: key,
                        projectId: project,
                        stageId: link.stageId,
                        parentId: link.commitId,
                        authorEmail,
                        message: 'HEAD',
                        content: contents[i]!,
                        isAutoSave: false,
                        isMutableHead: true
                    },
                    session
                );
                if (link.commitId === commit) headId = head.id;
            }
        },
        {
            via: 'studio',
            by: authorEmail,
            at: Date.now(),
            baseVersion: versionId ?? null,
            automatic,
            ...(pinned && !version ? { pinnedSource: pinned.source } : {}),
            snapshot: commit
        }
    );
    return { workspaceBranch: created._id.slice(project.length + 1), headId };
}

type Project = import('./mergeIntoMain').Project;
type Version = PublicDoc<import('@repo/db/documents').VersionDocument>;

/** Never substitute the current main working tree for a missing format. */
export async function experimentSeed(project: Project, version: Version | null, by: string) {
    const link = version?.snapshots[0];
    const first = link ? await dbCol.commits.findById(link.commitId) : null;
    const slides = version && first ? await versionSlides(dbCol.commits, version, first) : null;
    if (version && (version.projectId !== project.id || !slides))
        throw new WorkspaceError(
            'The starting version is missing a saved format. Choose another version.',
            409
        );
    const settings = version?.configuration?.value;
    return async (key: string, session: import('mongodb').ClientSession) => {
        if (
            settings &&
            !(await saveWorkspaceSettings(
                project.id + ':' + key,
                settings,
                0,
                'experiment',
                session
            ))
        )
            throw new WorkspaceError('Experiment settings changed. Reload and try again.', 409);
        for (const stage of project.stages) {
            if (stage.archivedAt) continue;
            const index = version?.snapshots.findIndex((s) => s.stageId === stage.id) ?? -1;
            await dbCol.commits.insert(
                {
                    projectId: project.id,
                    workspaceBranch: key,
                    stageId: stage.id,
                    ...experimentStart(
                        version && index >= 0
                            ? { id: version.snapshots[index]!.commitId, content: slides![index]! }
                            : null
                    ),
                    authorEmail: by,
                    message: 'HEAD',
                    isAutoSave: false,
                    isMutableHead: true,
                    content: slides?.[index] ?? {
                        slides: [{ id: crypto.randomUUID(), order: 0, name: 'Slide 1', layers: [] }]
                    }
                },
                session
            );
        }
    };
}

/** Git proves code ancestry only. Multiple visual versions between commits resolve to the latest saved one. */
export async function planGitExperiment(project: Project, by: string, history: string[]) {
    const origin = { via: 'git' as const, by, at: Date.now() };
    const projectId = project.id;
    const matches = await dbCol.versions.matchingSources(projectId, history);
    const saved = new Set(matches.map((v) => v.sourceCommit));
    const nearest = history.find((commit) => saved.has(commit));
    const likely = matches.filter((v) => v.sourceCommit === nearest);
    const version = likely.length ? await dbCol.versions.findById(likely[0]!.id) : null;
    if (
        !version &&
        (matches.length ||
            project.stages.some((s) => !s.archivedAt && s.headCommitId) ||
            (await dbCol.versions.find({ projectId }, { limit: 1 })).length)
    )
        return {
            origin: { ...origin, pending: true, candidates: likely.slice(0, 64).map((v) => v.id) }
        };
    return {
        origin: { ...origin, baseVersion: version?.id ?? null },
        initialize: await experimentSeed(project, version, by)
    };
}
