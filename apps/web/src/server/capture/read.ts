import type { AuthContext } from '@repo/db/documents';

import { objectStore } from '~/lib/assetStorage';

import { collections, dbCol } from '../collections';
import { actorFromAuthContext, canViewProject, resolveAssetAuthContext } from '../projectAuthz';
import { repository, type Repository } from '../workspace/store';
import { key } from './queue';

export async function historyImage(repo: Repository, commit: string, slide: string) {
    const job = await collections.captures.findOne({
        _id: key(commit, slide),
        schema: 1,
        project: repo.id,
        commit,
        slide
    });
    if (!job) return { status: 'missing' as const };
    const p = job.picture;
    if (job.status !== 'ready' || !p) return { status: job.status };
    const bytes = await repo.read(p.thumbnail);
    return {
        status: 'ready' as const,
        image: 'data:image/webp;base64,' + bytes.toString('base64'),
        source: p.source,
        updated: p.updated
    };
}

/** Publication pointers and permissions are checked on every read, including cached objects. */
export async function publishedStill(request: Request, context: { authContext?: AuthContext }) {
    const params = new URL(request.url).searchParams;
    const project = params.get('project') ?? '',
        commit = params.get('commit') ?? '';
    let slide = params.get('slide') ?? '';
    const headers = new Headers({
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff'
    });
    const unavailable = () => new Response(null, { status: 404, headers });
    if (!/^[0-9a-f]{24}$/.test(project) || !/^[0-9a-f]{24}$/.test(commit) || slide.length > 512)
        return unavailable();
    const record = await dbCol.projects.findById(project);
    const stage = record?.stages.find((s) => !s.archivedAt && s.publishedCommitId === commit);
    if (!record || record.deletedAt || !stage) return unavailable();
    if (record.visibility !== 'public') {
        const auth = await resolveAssetAuthContext(request, context);
        const actor = actorFromAuthContext(auth);
        if (auth.device) {
            const wall = auth.device.wallId && (await dbCol.walls.findByWallId(auth.device.wallId));
            if (!wall || wall.boundProjectId !== project || wall.boundCommitId !== commit)
                return unavailable();
        } else if (!actor || !(await canViewProject(actor, project))) return unavailable();
    }
    if (!slide) {
        const saved = await dbCol.commits.findById(commit);
        if (!saved || saved.projectId !== project || saved.stageId !== stage.id)
            return unavailable();
        slide = saved.content.slides.slice().sort((a, b) => a.order - b.order)[0]?.id;
        if (!slide) return unavailable();
    }
    const job = await collections.captures.findOne({
        _id: key(commit, slide, true),
        schema: 1,
        project,
        stage: stage.id,
        commit,
        slide
    });
    if (!job?.picture) return new Response(null, { status: 204, headers });
    const picture = job.picture;
    const bytes = await repository(collections.workspace, objectStore(), project).read(
        params.get('full') === '1' ? picture.image : picture.thumbnail
    );
    headers.set('Content-Type', 'image/webp');
    if (picture.updated) headers.set('X-Vizzy-Data-Time', String(picture.updated));
    if (picture.source) headers.set('X-Vizzy-Data-Source', picture.source);
    return new Response(new Uint8Array(bytes), { headers });
}
