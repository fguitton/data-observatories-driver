import { collections, dbCol } from '~/server/collections';
import { galleryPresentations } from '~/server/galleryPresentations';

import type { Release } from './runs';
import { WorkspaceError } from './store';

type Candidate = Pick<Release, 'services' | 'tasks' | 'boundTasks' | 'source' | 'configVersion'>;
export async function publicationImpact(
    project: string,
    stageId: string,
    action: 'publish' | 'unpublish',
    candidate?: Candidate
) {
    const row = await dbCol.projects.findById(project);
    const stage = row?.stages.find((s) => s.id === stageId && !s.archivedAt);
    if (!row || !stage || row.deletedAt) throw new WorkspaceError('Presentation unavailable', 404);
    const authority = row.stages.find((s) => s.id === row.defaultStageId && !s.archivedAt);
    const primary = stageId === row.defaultStageId;
    const lookup = async (s: typeof authority) =>
        s?.publishedCommitId
            ? collections.workspace.releases.findOne({
                  _id: s.publishedCommitId,
                  stage: s.id,
                  project
              })
            : null;
    const [before, showing, ending] = await Promise.all([
        lookup(stage),
        dbCol.walls.find({
            boundProjectId: project,
            boundSource: { $in: ['gallery', 'signage'] },
            boundCommitId: { $ne: null }
        }),
        // Unpublished, the format's Gallery presentations end (decision 121).
        action === 'unpublish' ? galleryPresentations(project, stageId) : []
    ]);
    const formats = new Map(
        await Promise.all(
            [
                ...new Set(showing.map((w) => w.boundCommitId).filter((id): id is string => !!id))
            ].map(async (id) => [id, (await dbCol.commits.findById(id))?.stageId] as const)
        )
    );
    const walls = showing.filter(
        (w) =>
            formats.get(w.boundCommitId!) === stageId && !ending.some((e) => e.wallId === w.wallId)
    );
    const next = action === 'publish' ? candidate : undefined;
    const old = primary ? Object.keys(before?.services ?? {}) : [];
    const names = primary ? Object.keys(next?.services ?? {}) : [];
    const runs = await collections.workspace.runs
        .find(
            { project, _id: { $in: names.map((name) => project + ':service:' + name) } },
            { projection: { _id: 1, paused: 1, contract: 1 } }
        )
        .toArray();
    const runFor = (name: string) => runs.find((r) => r._id === project + ':service:' + name);
    const tasks = (pin?: Candidate | null) =>
        (pin?.tasks ?? []).map((t) => t + (pin?.boundTasks?.includes(t) ? ' (bound)' : ''));
    return {
        primary,
        walls: walls.length,
        signage: walls.filter((w) => w.boundSource === 'signage').map((w) => w.name || w.wallId),
        sharedFormats:
            primary && (old.length || names.length)
                ? row.stages
                      .filter((s) => !s.archivedAt && s.id !== stageId && s.publishedCommitId)
                      .map((s) => s.name || s.id)
                : [],
        wallNames: walls.map((w) => w.name || w.wallId),
        ending: ending.map((w) => w.name || w.wallId),
        published: stage.publishedCommitId ?? null,
        defaultId: row.defaultStageId,
        defaultCommit: authority?.publishedCommitId ?? null,
        before: before?.source ?? null,
        after: next?.source ?? null,
        settingsBefore: before?.configVersion,
        settingsAfter: next?.configVersion,
        started: names.filter((n) => !old.includes(n)),
        stopped: old.filter((n) => !names.includes(n)),
        retained: names.filter((n) => old.includes(n)),
        paused: names.filter((n) => runFor(n)?.paused),
        incompatible: names.filter(
            (n) =>
                runFor(n)?.contract !== undefined &&
                runFor(n)?.contract !== next?.services?.[n].version
        ),
        tasksBefore: tasks(before),
        tasksAfter: tasks(next)
    };
}
