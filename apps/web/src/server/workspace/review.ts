import { versionSlides } from '@repo/db/collections';

import { objectStore } from '~/lib/assetStorage';
import { checkPrograms, type StageContent } from '~/lib/releaseChecks';
import { unversioned } from '~/lib/versions';
import { collections, dbCol } from '~/server/collections';

import { buildRevision } from './build';
import { compareRevision, describePrograms } from './comparison';
import { codeAt } from './git';
import { publicationImpact } from './impact';
import type { MergeDeps } from './mergeIntoMain';
import { readBundle, type Release } from './runs';
import { ensureBuilt, unbuilt } from './saveVersion';
import { CodeUnavailable, repository, WorkspaceError, type Repository, type Head } from './store';

/** A pinned release already has a validated bundle. Never silently rebuild history with today's branch settings. */
export function recordedSettings(
    config: import('@repo/db/documents').VersionDocument['configuration']
) {
    if (!config)
        throw new WorkspaceError(
            'This version predates saved program settings. Start an experiment from it, review the settings and save a new version.',
            409
        );
    return config;
}

export async function validatePinned(id: string, content: StageContent, release: Release) {
    const repo = repository(collections.workspace, objectStore(), id);
    // Review the durable artifact even on a gateway with a warm runtime cache.
    const bundle = JSON.parse((await repo.read(release.artifact)).toString()) as Awaited<
        ReturnType<typeof readBundle>
    >;
    const metadata = bundle as typeof bundle & { commit?: string; configVersion?: number };
    if (metadata.commit !== release.source || metadata.configVersion !== release.configVersion)
        throw new WorkspaceError(
            'The code in this release doesn’t match the saved code. Review it again.',
            409
        );
    checkPrograms(content, bundle.programs);
    if (bundle.media) {
        const { validateLibrary } = await import('./library');
        await validateLibrary(repo, bundle.media);
    }
    return bundle;
}
async function load(repo: Repository, id: string) {
    const commit = await dbCol.commits.findById(id);
    if (
        !commit ||
        commit.projectId !== repo.id ||
        commit.workspaceBranch !== repo.branch ||
        commit.isMutableHead ||
        commit.isAutoSave
    )
        throw new WorkspaceError('Choose a saved version of the presentation.');
    return commit;
}
/**
 * The version a saved snapshot belongs to, built if its build is still pending (VER-12). Refuses
 * a snapshot with no version, a version whose build failed, and one with code that can't be
 * built here.
 */
export async function builtVersion(
    deps: MergeDeps,
    repo: Repository,
    commit: Awaited<ReturnType<typeof load>>
) {
    const { publishVersionName } = await import('../projects');
    const name = (await publishVersionName(repo.id, commit.stageId, commit.id)) ?? 'This version';
    const version = commit.versionId ? await dbCol.versions.findById(commit.versionId) : null;
    if (!version || version.build.status === 'historical')
        throw new WorkspaceError(unversioned(name), 409);
    const snapshots = await versionSlides(dbCol.commits, version, commit);
    if (!snapshots) throw new WorkspaceError('The saved version does not match these slides.', 409);
    if (!version.sourceCommit)
        throw new WorkspaceError('This version has no code. Publish it as slides only.', 409);
    if (version.build.status === 'pending') recordedSettings(version.configuration);
    let reason: WorkspaceError | undefined;
    const build = await ensureBuilt(deps, repo, version, snapshots, (error) => (reason = error));
    if (build.status === 'failed')
        throw new WorkspaceError(name + ' didn’t build: ' + build.error, 422);
    if (build.status === 'pending') throw new WorkspaceError(unbuilt(name, reason), 503);
    return { source: version.sourceCommit, name, configuration: version.configuration };
}

export async function review(deps: MergeDeps, repo: Repository, base: Head, id: string) {
    const commit = await load(repo, id);
    const { name, source, configuration } = await builtVersion(deps, repo, commit);
    const release = await collections.workspace.releases.findOne({
        _id: id,
        project: repo.id,
        stage: commit.stageId
    });
    if (release && release.source !== source)
        throw new WorkspaceError('The release source differs from the saved version.', 409);
    const build = release
        ? await validatePinned(repo.id, commit.content, release)
        : await buildRevision(
              repo,
              await codeAt(repo, source),
              recordedSettings(configuration)
          ).catch((error: unknown) => {
              if (error instanceof CodeUnavailable)
                  throw new WorkspaceError(unbuilt(name, error), 503);
              throw error;
          });
    try {
        checkPrograms(commit.content, build.programs);
    } catch (e) {
        throw new WorkspaceError((e as Error).message, 422);
    }
    const artifact = release?.artifact ?? ('hash' in build ? build.hash : '');
    const bundle = await readBundle(repo, artifact);
    const candidate = { content: commit.content, bundle };
    const impact = await publicationImpact(repo.id, commit.stageId, 'publish', {
        source,
        services: bundle.services,
        tasks: Object.keys(bundle.schedules),
        boundTasks: bundle.boundTasks,
        configVersion: bundle.configVersion
    });
    const published = impact.published;
    let comparison;
    if (published) {
        const current = await dbCol.commits.findById(published);
        if (!current || current.projectId !== repo.id || current.stageId !== commit.stageId)
            throw new WorkspaceError('The published version changed. Reload this page.', 409);
        const pin = await collections.workspace.releases.findOne({
            _id: published,
            project: repo.id,
            stage: commit.stageId
        });
        const prior = pin ? await readBundle(repo, pin.artifact) : undefined;
        comparison = {
            artifact: pin?.artifact ?? null,
            source: pin?.source ?? null,
            changes: compareRevision({ content: current.content, bundle: prior }, candidate)
        };
    }
    return {
        published,
        impact,
        comparison,
        version: base.version,
        commit: id,
        content: commit.content,
        pinned: !!release,
        source,
        artifact,
        media: Object.entries(bundle.media ?? {}).map(([path, { name, id, version }]) => ({
            path,
            name,
            id,
            version
        })),
        programs: describePrograms(candidate),
        schedules: build.schedules,
        services: bundle.services,
        boundTasks: bundle.boundTasks
    };
}
