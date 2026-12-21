import { objectStore } from '~/lib/assetStorage';
import { checkPrograms, type StageContent } from '~/lib/releaseChecks';

import { collections } from '../collections';
import { libraryCall } from './library';
import type { readBundle, Release } from './runs';
import { repository, type Repository, editorLimit, WorkspaceError } from './store';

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
/** Shared, read-only bundle lookup, also used by the offline renderer. */
export async function readProgramAsset(
    repo: Repository,
    bundle: import('./build').Bundle,
    hash: string,
    name: string,
    raw: unknown
) {
    if (name === '#asset') {
        if (
            typeof raw !== 'string' ||
            !raw.startsWith('assets/') ||
            !bundle.assets ||
            !Object.hasOwn(bundle.assets, raw)
        )
            throw new WorkspaceError('Unknown release asset', 404);
        return { result: (await repo.read(bundle.assets[raw])).toString('utf8') };
    }
    if (!raw || typeof raw !== 'object' || !('path' in raw) || typeof raw.path !== 'string')
        throw new WorkspaceError('Invalid asset request');
    const input = raw as Parameters<typeof libraryCall>[3];
    if (
        (name === '#assetInfo' || name === '#assetPart' || name === '#assetTile') &&
        typeof input?.path === 'string' &&
        input.path.startsWith('library/')
    )
        return { result: await libraryCall(repo, bundle.media, name, input) };
    if (name === '#assetInfo') {
        const path = input?.path;
        if (
            typeof path !== 'string' ||
            !path.startsWith('assets/') ||
            bundle.assetSizes?.[path] === undefined
        )
            throw new WorkspaceError('Unknown release asset', 404);
        return {
            result: {
                source: 'git',
                partSize: editorLimit,
                name: path.split('/').pop(),
                size: bundle.assetSizes[path],
                version: hash
            }
        };
    }
    if (name === '#assetPart') {
        if (input?.version !== undefined && input.version !== hash)
            throw new WorkspaceError('Asset changed', 409);
        const path = input?.path,
            index = input?.index;
        if (
            typeof path !== 'string' ||
            !path.startsWith('assets/') ||
            typeof index !== 'number' ||
            !Number.isSafeInteger(index) ||
            index < 0
        )
            throw new WorkspaceError('Invalid asset request');
        const chunks =
            bundle.assetParts?.[path] ?? (bundle.assets?.[path] ? [bundle.assets[path]] : []);
        if (!chunks[index]) throw new WorkspaceError('Unknown release asset part', 404);
        return {
            result: {
                data: (await repo.read(chunks[index])).toString('base64'),
                more: index + 1 < chunks.length
            }
        };
    }
    throw new WorkspaceError('Unavailable asset', 404);
}
