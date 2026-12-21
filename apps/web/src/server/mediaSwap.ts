import { createHash } from 'node:crypto';

import { createCollections } from '@repo/db/collections';
import type { CommitDocument } from '@repo/db/documents';
import { retentionCollections, workspaceCollections } from '@repo/db/project-library';
import { ObjectId, type Db, type ClientSession } from 'mongodb';

import { replaceMediaSource } from '~/lib/mediaReplace';
import { mediaKind, pendingUpload, type Upload } from '~/lib/mediaSwap';
import { createImageDeepZoomLayerDescriptor } from '~/lib/mediaUtils';

import type { WorkspaceDocuments } from './collections';
import { recordedStorage } from './mediaAccounting';
import { prepareSlides, type MergeDeps } from './workspace/mergeIntoMain';
import { holding } from './workspace/saveVersion';

type Layer = CommitDocument['content']['slides'][number]['layers'][number];
type Access = { shared: boolean; email: string; edit: (id: string) => Promise<boolean> };
type Services = Pick<MergeDeps, 'serialize' | 'relay' | 'announce' | 'flush'> & {
    audit: (
        session: ClientSession,
        project: string,
        heads: string[],
        keys: string[]
    ) => Promise<void>;
};
function matches(layer: Layer, asset: Upload) {
    if (layer.type !== mediaKind(asset)) return false;
    const zoom = layer.deepZoom as { assetId?: string } | undefined;
    return zoom?.assetId
        ? zoom.assetId === asset.id
        : layer.url === asset.url || layer.url === '/api/assets/' + asset.url;
}
function stale(): never {
    throw Error('The files or drafts changed. Review usage again before replacing.');
}
function blocked(): never {
    throw Error('You need permission to edit every affected project.');
}
const scopeOf = (a: Upload) => (a.public ? 'shared' : a.projectId);

async function planSwap(db: Db, id: string, access: Access) {
    const rows = retentionCollections(db);
    const repo = createCollections(db);
    const workspace = workspaceCollections<WorkspaceDocuments>(db);
    const old = await repo.assets.findById(id);
    if (!old || old.deletedAt || old.hidden || !mediaKind(old))
        throw Error('Choose an available image or video.');
    if (old.public ? !access.shared : !(await access.edit(old.projectId))) blocked();
    const projects = new Map<string, { name: string; updatedAt: number }>();
    const refs = new Set<string>();
    const drafts: {
        head: string;
        revision: number;
        project: string;
        format: string;
        branch: string;
        slides: string[];
        uses: number;
    }[] = [];
    const bindings: { scope: string; version: number; keys: string[] }[] = [];
    let locked = 0;
    let archived = 0;
    async function active(scope: string) {
        const ref = await workspace.heads.findOne(
            { _id: scope },
            { projection: { gitHidden: 1, origin: 1 } }
        );
        if (!ref || ref.gitHidden || ref.origin?.pending) return false;
        refs.add(scope);
        return true;
    }
    const path = {
        $or: [
            { 'content.slides.layers.url': { $in: [old.url, '/api/assets/' + old.url] } },
            { 'content.slides.layers.deepZoom.assetId': id }
        ],
        ...(!old.public ? { projectId: new ObjectId(old.projectId) } : {})
    };
    const saved = await rows.commits.countDocuments({ ...path, isMutableHead: { $ne: true } });
    const released = await rows.commits.countDocuments({
        ...path,
        isMutableHead: { $ne: true },
        $and: [{ $or: [{ releaseNumber: { $gt: 0 } }, { releaseArtifact: { $ne: null } }] }]
    });
    // Stream the mutable heads. Do not materialise all historical canvases to count their uses.
    const heads = rows.commits
        .find({ ...path, isMutableHead: true }, { projection: { _id: 1 } })
        .sort({ _id: 1 });
    for await (const item of heads) {
        const head = await repo.commits.findById(item._id);
        if (!head?.isMutableHead) stale();
        const project = await repo.projects.findById(head.projectId);
        const stage = project?.stages.find((s) => s.id === head.stageId);
        if (
            !project ||
            project.deletedAt ||
            !stage ||
            stage.archivedAt ||
            (head.workspaceBranch
                ? !(await active(head.projectId + ':' + head.workspaceBranch))
                : stage.headCommitId !== head.id)
        ) {
            archived++;
            continue;
        }
        if (!projects.has(project.id) && !(await access.edit(project.id))) blocked();
        const slides: string[] = [];
        let uses = 0;
        for (const slide of head.content.slides) {
            const layers = slide.layers.filter((l) => matches(l, old));
            if (layers.length) slides.push(slide.name);
            locked += layers.filter(
                (l) => (l.config as { locked?: boolean } | undefined)?.locked
            ).length;
            uses += layers.length;
        }
        if (!uses) continue;
        projects.set(project.id, { name: project.name, updatedAt: project.updatedAt });
        drafts.push({
            head: head.id,
            revision: head.contentRevision ?? 0,
            project: project.id,
            format: stage.name,
            branch: head.workspaceBranch ?? '',
            slides,
            uses
        });
    }
    if (!old.public) {
        const project = await repo.projects.findById(old.projectId);
        if (!project || project.deletedAt) stale();
        const settings = rows.settings
            .find(
                {
                    scope: 'workspace',
                    projectId: new RegExp(
                        '^' + new ObjectId(old.projectId).toHexString() + '(:|$)'
                    ),
                    'value.library': { $exists: true }
                },
                { projection: { projectId: 1, version: 1, 'value.library': 1 } }
            )
            .sort({ projectId: 1 });
        for await (const row of settings) {
            const keys = Object.keys(row.value.library).filter((k) => row.value.library[k] === id);
            if (!keys.length) continue;
            if (keys.some((k) => !/^library\/[a-zA-Z0-9_/-]+$/.test(k)))
                throw Error('Check this project’s library links before replacing.');
            if (row.projectId !== old.projectId && !(await active(row.projectId))) {
                archived++;
                continue;
            }
            projects.set(project.id, { name: project.name, updatedAt: project.updatedAt });
            bindings.push({ scope: row.projectId, version: row.version, keys });
        }
    }
    const review = createHash('sha256')
        .update(
            JSON.stringify([
                old.id,
                old.url,
                old.updatedAt,
                old.public,
                old.projectId,
                drafts,
                bindings,
                locked,
                [...projects]
            ])
        )
        .digest('hex');
    return { old, projects, refs, drafts, bindings, locked, review, saved, released, archived };
}

export async function reviewMedia(db: Db, id: string, access: Access) {
    const { old, projects, drafts, bindings, review, locked, saved, released, archived } =
        await planSwap(db, id, access);
    return {
        review,
        locked,
        saved,
        released,
        archived,
        projects: projects.size,
        usage: drafts.map((d) => ({
            head: d.head,
            name: projects.get(d.project)!.name,
            format: d.format,
            branch: d.branch,
            slides: d.slides,
            uses: d.uses
        })),
        links: bindings.flatMap((b) =>
            b.keys.map((key) => ({ key, branch: b.scope.slice(old.projectId.length + 1) }))
        ),
        storage: await recordedStorage(db, scopeOf(old))
    };
}

export async function replaceInDrafts(
    db: Db,
    id: string,
    target: string,
    review: string,
    access: Access,
    services: Services
) {
    const plan = await planSwap(db, id, access);
    const { old, drafts, projects, bindings } = plan;
    if (plan.review !== review || !projects.size || id === target) stale();
    if (plan.locked) throw Error('Unlock the affected layers first.');
    const repo = createCollections(db);
    const rows = retentionCollections(db);
    const workspace = workspaceCollections<WorkspaceDocuments>(db);
    const next = await repo.assets.findById(target);
    if (!next || next.hidden || next.deletedAt || scopeOf(old) !== scopeOf(next)) stale();
    const kind = mediaKind(next);
    if (!kind || kind !== mediaKind(old)) throw Error('Choose a file of the same type.');
    if (pendingUpload(next) || (bindings.length && !next.mediaIndex))
        throw Error('The replacement file is not ready.');
    const source = {
        kind,
        url: next.url,
        deepZoom: createImageDeepZoomLayerDescriptor(next),
        blurhash: next.blurhash ?? undefined,
        previewUrl: next.previewUrl ?? undefined,
        duration: next.duration,
        serverTime: Date.now()
    } as const;
    for (const d of drafts)
        if (!(await services.flush(d.head)))
            throw Error('An editor could not save its changes. Try again.');
    let notified = true;
    await holding(
        services,
        drafts.map((d) => d.head),
        async () => {
            const changes: (Awaited<ReturnType<typeof prepareSlides>> & { project: string })[] = [];
            for (const draft of drafts) {
                const head = await repo.commits.findById(draft.head);
                if (!head || !head.isMutableHead || (head.contentRevision ?? 0) !== draft.revision)
                    stale();
                const main = head.content.slides;
                const merged = main.map((slide) => ({
                    ...slide,
                    layers: slide.layers.map((layer) =>
                        matches(layer, old)
                            ? (replaceMediaSource(
                                  layer as unknown as Parameters<typeof replaceMediaSource>[0],
                                  source
                              ) as unknown as Layer)
                            : layer
                    )
                }));
                const prepared = await prepareSlides(
                    repo,
                    {
                        stage: { id: head.stageId, name: draft.format },
                        head: head.id,
                        mainTip: head.parentId,
                        branchTip: null,
                        main,
                        merged
                    },
                    draft.project
                );
                if (prepared.revision !== draft.revision) stale();
                changes.push({ ...prepared, project: draft.project });
            }
            await db.client.withSession((session) =>
                session.withTransaction(
                    async () => {
                        for (const file of [old, next]) {
                            const result = await rows.assets.updateOne(
                                {
                                    _id: new ObjectId(file.id),
                                    url: file.url,
                                    projectId: new ObjectId(file.projectId),
                                    public: file.public ? true : { $ne: true },
                                    deletedAt: null,
                                    hidden: { $ne: true },
                                    updatedAt: file.updatedAt ?? null,
                                    ...(file === next
                                        ? {
                                              mediaFailure: null,
                                              mediaProcessing: { $ne: true },
                                              deepZoom: file.deepZoom ?? null,
                                              'mediaIndex.version': file.mediaIndex?.version ?? null
                                          }
                                        : {})
                                },
                                { $set: { updatedAt: Date.now() } },
                                { session }
                            );
                            if (!result.matchedCount) stale();
                        }
                        for (const [project, p] of projects) {
                            const guard = await rows.projects.updateOne(
                                {
                                    _id: new ObjectId(project),
                                    updatedAt: p.updatedAt ?? null,
                                    deletedAt: null
                                },
                                { $set: { updatedAt: Date.now() } },
                                { session }
                            );
                            if (!guard.matchedCount) stale();
                        }
                        for (const scope of plan.refs) {
                            const ref = await workspace.heads.updateOne(
                                {
                                    _id: scope,
                                    gitHidden: { $ne: true },
                                    'origin.pending': { $ne: true }
                                },
                                { $set: { mergeFence: new ObjectId().toHexString() } },
                                { session }
                            );
                            if (!ref.matchedCount) stale();
                        }
                        for (const b of bindings) {
                            const saved = await rows.settings.updateOne(
                                { scope: 'workspace', projectId: b.scope, version: b.version },
                                {
                                    $set: {
                                        ...Object.fromEntries(
                                            b.keys.map((k) => ['value.library.' + k, target])
                                        ),
                                        updatedAt: new Date().toISOString(),
                                        updatedBy: access.email
                                    },
                                    $inc: { version: 1 }
                                },
                                { session }
                            );
                            if (!saved.matchedCount) stale();
                        }
                        for (const p of changes)
                            await repo.commits.stageMediaReplacement(
                                session,
                                p.plan.head,
                                p.revision,
                                p.slides,
                                p.checkpoints,
                                p.index.update
                            );
                        for (const project of projects.keys())
                            await services.audit(
                                session,
                                project,
                                drafts.filter((d) => d.project === project).map((d) => d.head),
                                bindings.flatMap((b) => b.keys)
                            );
                    },
                    { writeConcern: { w: 'majority' } }
                )
            );
            // Notification errors cannot roll back an already committed replacement.
            for (const p of changes)
                for (const delta of p.deltas) {
                    try {
                        services.relay(delta);
                    } catch (error) {
                        notified = false;
                        console.error('[Media] Could not relay replacement', error);
                    }
                }
            for (const project of projects.keys())
                await services
                    .announce({
                        project,
                        code: null,
                        slides: changes
                            .filter((p) => p.project === project)
                            .map((p) => ({
                                commitId: p.plan.head,
                                revision: p.revision + 1,
                                slides: p.index.slides,
                                changedPrograms: p.changedPrograms
                            }))
                    })
                    .catch((error) => {
                        notified = false;
                        console.error('[Media] Could not refresh displays', error);
                    });
        }
    );
    return { notified };
}
