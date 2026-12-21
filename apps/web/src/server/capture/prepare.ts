import { extname } from 'node:path';

import { matchesSnapshot } from '@repo/db/collections';
import { env } from '@repo/env';

import { ASSET_MIME_TYPES } from '~/lib/assetMime';
import { assetReader, objectStore, parseByteRange } from '~/lib/assetStorage';
import type { CaptureScene } from '~/lib/capture';
import {
    isFontAsset,
    isImageTileInBounds,
    stripFileExtension,
    parseImageTilePath
} from '~/lib/mediaUtils';
import { mediaFilename } from '~/lib/publishedMedia';
import { ASSET_DIR } from '~/lib/serverVariables';
import { LayerSchema } from '~/lib/types';

import { dbCol, collections } from '../collections';
import { imageTileBytes } from '../imageTileBytes';
import { readProgramAsset, recordedSettings, validatePinned } from '../workspace/artifact';
import { buildRevision } from '../workspace/build';
import { codeAt } from '../workspace/git';
import { readBundle } from '../workspace/runs';
import { digest, repository } from '../workspace/store';
import type { Resources } from './browser';
import { captureData } from './data';
import type { Job } from './queue';

export async function prepare(job: Job, renderer: string) {
    const { project, stage, commit, version, layout, slide } = job;
    const [v, saved, record, release] = await Promise.all([
        dbCol.versions.findById(version),
        dbCol.commits.findById(commit),
        dbCol.projects.findById(project),
        collections.workspace.releases.findOne({ _id: commit, project, stage })
    ]);
    const selected = saved?.content.slides.find((s) => s.id === slide);
    if (
        !v ||
        v.projectId !== project ||
        !saved ||
        !selected ||
        saved.stageId !== stage ||
        !matchesSnapshot(v, saved) ||
        !record ||
        record.deletedAt ||
        record.customRenderUrl ||
        !record.stages.some((s) => s.id === stage) ||
        v.build.status === 'failed'
    )
        throw Error('Unavailable saved slide');
    const repo = repository(collections.workspace, objectStore(), project, v.branch);
    if (release && v.sourceCommit && release.source !== v.sourceCommit)
        throw Error('Source mismatch');
    const artifact =
        release?.artifact ??
        (v.sourceCommit
            ? (
                  await buildRevision(
                      repo,
                      await codeAt(repo, v.sourceCommit),
                      recordedSettings(v.configuration)
                  )
              ).hash
            : undefined);
    const bundle = release
        ? await validatePinned(project, saved.content, release)
        : artifact
          ? await readBundle(repo, artifact)
          : undefined;
    const entries: CaptureScene['entries'] = {};
    for (const p of bundle?.programs ?? []) {
        if (!['slide', 'application', 'element'].includes(p.kind)) continue;
        entries[p.kind + '/' + p.name] = {
            code: p.code,
            defaults: Object.fromEntries(
                Object.entries(p.parameters ?? {}).map(([k, f]) => [k, f.default])
            )
        };
    }
    const layers = selected.layers.map((l) => LayerSchema.parse(l));
    if (layers.some((l) => l.type === 'web' && l.config.visible && !l.url.startsWith('vizzy:')))
        throw Error('External content');
    const files = new Set<string>();
    const tiles = new Set<string>();
    for (const l of layers) {
        if (l.type === 'image' || l.type === 'video') {
            const name = mediaFilename(l.url);
            if (name) files.add(name);
            if (l.type === 'image' && l.deepZoom) {
                tiles.add(l.deepZoom.assetId);
                files.add(l.deepZoom.previewUrl);
            }
        }
    }
    const hasMap = layers.some((l) => l.type === 'map');
    const assets = (
        await Promise.all([
            dbCol.assets.findByProject(project, false),
            dbCol.assets.findPublic(false)
        ])
    )
        .flat()
        .filter(
            (asset) =>
                !asset.deletedAt &&
                !asset.hidden &&
                (files.has(asset.url) ||
                    (!!asset.previewUrl && files.has(asset.previewUrl)) ||
                    tiles.has(asset.id) ||
                    isFontAsset(asset))
        );
    const fonts = assets.filter(isFontAsset).map((asset) => ({
        name: stripFileExtension(asset.name),
        url: '/api/assets/' + asset.url
    }));
    const allowed = new Set(
        assets.flatMap((a) => [a.url, a.previewUrl]).filter((name) => name && files.has(name))
    );
    const scene: CaptureScene = {
        layout,
        project,
        commit,
        slide,
        program: selected.program,
        layers,
        entries,
        fonts,
        slides: saved.content.slides.map(({ id, name }) => ({ id, name })),
        now: saved.createdAt,
        elapsed: 2000
    };
    if (bundle && artifact && Object.keys(entries).length) {
        scene.data = await captureData(collections.workspace.runs, repo, bundle, artifact, scene);
        if (scene.data?.source === 'snapshot') scene.now = scene.data.updated;
    }
    const versions = assets.map((a) => [
        a.id,
        a.mediaIndex?.version,
        a.url,
        a.previewUrl,
        a.size,
        a.updatedAt
    ]);
    const fingerprint = digest(
        JSON.stringify([
            renderer,
            layout,
            selected,
            versions,
            artifact,
            hasMap ? env.MAP_TILE_ARCHIVE : null,
            artifact ? [scene.slides, scene.data, scene.now] : null
        ])
    );
    const reader = assetReader(ASSET_DIR);
    const resources: Resources = {
        async asset(name, input) {
            if (!bundle || !artifact) throw Error('No program');
            return (await readProgramAsset(repo, bundle, artifact, name, input)).result;
        },
        async media(path, header) {
            const url = new URL(path, 'https://capture.invalid');
            if (url.pathname.startsWith('/api/assets/')) {
                const name = mediaFilename(url.pathname);
                if (name && (allowed.has(name) || fonts.some((f) => f.url === url.pathname))) {
                    const size = await reader.size(name);
                    if (size) {
                        const requested = header ? parseByteRange(header, size) : null;
                        const start = requested?.start ?? 0;
                        const end = Math.min(
                            requested?.end ?? size - 1,
                            start + 8 * 1024 * 1024 - 1
                        );
                        if (!requested && size > 32 * 1024 * 1024)
                            throw Error('Media exceeds capture limit');
                        const headers: Record<string, string> = {
                            'Content-Type':
                                ASSET_MIME_TYPES[extname(name).toLowerCase()] ??
                                'application/octet-stream',
                            'Content-Length': String(requested ? end - start + 1 : size),
                            'Accept-Ranges': 'bytes',
                            'X-Content-Type-Options': 'nosniff'
                        };
                        if (requested)
                            headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
                        return new Response(
                            await reader.stream(
                                name,
                                requested ? { start, end } : undefined,
                                AbortSignal.timeout(10000)
                            ),
                            { status: requested ? 206 : 200, headers }
                        );
                    }
                }
            }
            if (url.pathname.startsWith('/api/image-tiles/')) {
                const tile = parseImageTilePath(url.pathname.slice('/api/image-tiles/'.length));
                const asset = tile && assets.find((a) => a.id === tile.assetId);
                if (
                    tile &&
                    tiles.has(tile.assetId) &&
                    asset?.deepZoom &&
                    isImageTileInBounds(asset.deepZoom, tile)
                )
                    return new Response(await imageTileBytes(tile, 'visible'), {
                        headers: { 'Content-Type': 'image/webp' }
                    });
            }
            const map =
                /^\/api\/projects\/([a-f0-9]+)\/tiles\/protomaps\/(\d{1,2})\/(\d{1,10})\/(\d{1,10})$/.exec(
                    url.pathname
                );
            if (map && map[1] === project && hasMap && env.MAP_TILE_ARCHIVE) {
                const [z, x, y] = map.slice(2).map(Number);
                if (z <= 22 && x < 2 ** z && y < 2 ** z)
                    return (await import('../tileArchive')).vectorTile(
                        env.MAP_TILE_ARCHIVE,
                        z,
                        x,
                        y
                    );
            }
            throw Error('Unknown resource');
        }
    };
    return { scene, repo, resources, fingerprint };
}
