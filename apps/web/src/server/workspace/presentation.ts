import { type PublicDoc, versionSlides } from '@repo/db/collections';
import { getWorkspaceSettings } from '@repo/db/config';
import type { ProjectDocument } from '@repo/db/documents';
import { ObjectId } from 'mongodb';

import { workspaceSettings } from '~/lib/workspace';
import { z } from '~/lib/zod';
import { dbCol, collections } from '~/server/collections';

import { indexLibrary, libraryCall } from './library';
import { readBundle } from './runs';
import { WorkspaceError, type Repository } from './store';

const missing = () => new WorkspaceError('This format or version is unavailable.', 404);

/** Read through the same project-scoped access check for JSON, metadata, parts and tiles.
 * Never create a ref, snapshot, settings record, media token or working copy on read. */
export async function localPresentation(
    repo: Repository,
    project: PublicDoc<ProjectDocument>,
    url: URL
) {
    const query = url.searchParams;
    const format = query.get('format') ?? project.defaultStageId;
    const stage = project.stages.find((s) => s.id === format);
    const version = query.has('version')
        ? z.coerce.number().int().positive().safe().parse(query.get('version'))
        : null;
    if (!stage || (!version && stage.archivedAt) || (version && repo.branch)) throw missing();
    const resolve = async () => {
        if (version) {
            const saved = await dbCol.versions.numbered(project.id, version);
            const link = saved?.snapshots.find((s) => s.stageId === format);
            if (!saved || !link) throw missing();
            const row = await dbCol.commits.findById(link.commitId);
            if (!row || row.stageId !== format || !(await versionSlides(dbCol.commits, saved, row)))
                throw missing();
            const pin = await collections.workspace.releases.findOne({
                _id: link.commitId,
                project: repo.id,
                stage: format
            });
            return {
                row,
                configuration: saved.configuration,
                source: saved.sourceCommit,
                sourceNotRecorded: saved.sourceNotRecorded,
                pin
            };
        }
        const code = await repo.head();
        if (repo.branch && (!code.version || code.gitHidden)) throw missing();
        if (code.origin?.pending)
            throw new WorkspaceError('Choose the starting slides in Versions first.', 409);
        const row = repo.branch
            ? await dbCol.commits.findOne({
                  projectId: new ObjectId(project.id),
                  workspaceBranch: repo.branch,
                  stageId: format,
                  isMutableHead: true
              })
            : stage.headCommitId
              ? await dbCol.commits.findById(stage.headCommitId)
              : null;
        if (
            row &&
            (row.projectId !== repo.id ||
                row.stageId !== format ||
                (row.workspaceBranch ?? '') !== (repo.branch ?? ''))
        )
            throw missing();
        const scope = repo.id + (repo.branch ? ':' + repo.branch : '');
        const configuration = (await getWorkspaceSettings(scope)) ?? {
            version: 0,
            value: { sdk: 1, schedules: {} }
        };
        return { row, configuration, source: code.commit || null };
    };
    const { row, configuration, source, sourceNotRecorded, pin } = await resolve();
    const value = configuration ? workspaceSettings.parse(configuration.value) : null;
    const media = pin
        ? ((await readBundle(repo, pin.artifact)).media ?? {})
        : await indexLibrary(repo, value?.library ?? {});
    if (query.has('asset')) {
        const path = z.string().max(160).startsWith('library/').parse(query.get('asset'));
        const item = Object.hasOwn(media, path) ? media[path] : undefined;
        if (!item) throw missing();
        const upload = await dbCol.assets.findById(item.id);
        if (
            !upload ||
            upload.projectId !== repo.id ||
            upload.deletedAt ||
            upload.hidden ||
            upload.public
        )
            throw missing();
        const num = z.coerce.number().int().nonnegative().safe();
        const input = {
            path,
            version: query.get('revision') ?? undefined,
            index: query.has('part') ? num.parse(query.get('part')) : undefined,
            variant: query.has('variant')
                ? z.union([z.literal('poster'), num.positive()]).parse(query.get('variant'))
                : undefined,
            ...(query.has('z')
                ? {
                      x: num.parse(query.get('x') ?? undefined),
                      y: num.parse(query.get('y') ?? undefined),
                      z: num.parse(query.get('z'))
                  }
                : {})
        };
        return libraryCall(
            repo,
            media,
            query.has('z') ? '#assetTile' : query.has('part') ? '#assetPart' : '#assetInfo',
            input
        );
    }
    const library = Object.fromEntries(
        Object.entries(media).map(([path, record]) => {
            const params = new URLSearchParams({ format, asset: path, revision: record.version });
            if (version) params.set('version', String(version));
            return [path, { revision: record.version, url: url.pathname + '?' + params }];
        })
    );
    return {
        schema: 1,
        version,
        format,
        layout: stage.layout,
        source,
        sourceNotRecorded: !!sourceNotRecorded,
        settings: value,
        library,
        slides: [...(row?.content.slides ?? [])].sort((a, b) => a.order - b.order)
    };
}
