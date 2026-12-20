import { versionSlides, type PublicDoc } from '@repo/db/collections';
import { saveWorkspaceSettings } from '@repo/db/config';
import type { CommitDocument } from '@repo/db/documents';

import { objectStore } from '~/lib/assetStorage';
import { collections, dbCol } from '~/server/collections';

import { forkSource } from './git';
import { readBundle } from './runs';
import { settings } from './settings';
import { repository, WorkspaceError } from './store';

/** Create the ref, settings and all saved format bases together. No working tree is a fallback. */
export async function branchWorkspace(
    snapshot: PublicDoc<CommitDocument>,
    formats: Set<string>,
    name: string,
    authorEmail: string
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
        : base
          ? (await settings(source)).value
          : null;
    const links = version?.snapshots ?? [{ commitId: commit, stageId: snapshot.stageId }];
    let headId = '';
    const created = await forkSource(source, name, base, async (key, session) => {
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
    });
    return { workspaceBranch: created._id.slice(project.length + 1), headId };
}
