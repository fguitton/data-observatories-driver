import { matchesSnapshot } from '@repo/db/collections';

import { dbCol, collections } from '../collections';
import { queue } from './queue';

export async function scheduleVersion(versionId: string, published?: string) {
    const version = await dbCol.versions.findById(versionId);
    if (!version) return;
    const project = await dbCol.projects.findById(version.projectId);
    if (!project || project.deletedAt || project.customRenderUrl) return;
    for (const link of version.snapshots) {
        if (published && published !== link.commitId) continue;
        const layout = project.stages.find((s) => s.id === link.stageId)?.layout;
        const saved = layout && (await dbCol.commits.findById(link.commitId));
        if (!layout || !saved || !matchesSnapshot(version, saved)) continue;
        const jobs = queue(collections.captures);
        for (const [index, slide] of saved.content.slides
            .slice()
            .sort((a, b) => a.order - b.order)
            .entries())
            await jobs.schedule(
                {
                    project: version.projectId,
                    published: !!published,
                    version: version.id,
                    commit: saved.id,
                    stage: link.stageId,
                    slide: slide.id,
                    layout
                },
                published ? (index === 0 ? 100 : 60) : 20
            );
    }
}
export async function schedulePublication(id: string) {
    const saved = await dbCol.commits.findById(id);
    if (saved?.versionId) await scheduleVersion(saved.versionId, id);
}
