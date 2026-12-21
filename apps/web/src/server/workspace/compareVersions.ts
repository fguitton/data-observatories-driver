import { isDeepStrictEqual as equal } from 'node:util';

import {
    matchesSnapshot,
    type CommitsCollection,
    type VersionsCollection
} from '@repo/db/collections';
import type { CommitDocument } from '@repo/db/documents';

import { mergeSlides } from '~/lib/slideMerge';
import { divergence } from '~/lib/versionGraph';

import { compareSavedCode } from './git';
import { WorkspaceError, type Repository } from './store';
import { mergeSettings } from './versionSettings';

type Slides = CommitDocument['content']['slides'];
function fields(a: object, b: object) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
        (k) => !equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
    );
}
export function slideChanges(before: Slides, after: Slides) {
    const left = new Map(before.map((s, i) => [s.id, { s, i }]));
    const right = new Map(after.map((s, i) => [s.id, { s, i }]));
    const changes: string[] = [];
    for (const [id, { s, i }] of left) {
        const next = right.get(id);
        if (!next) {
            changes.push('Removed ' + s.name);
            continue;
        }
        const touched = fields(s, next.s).filter((k) => k !== 'order' && k !== 'layers');
        if (next.i !== i || next.s.order !== s.order)
            touched.push('position ' + (i + 1) + ' → ' + (next.i + 1));
        if (!equal(s.layers, next.s.layers)) {
            const attrs = new Set<string>();
            for (let j = 0; j < Math.max(s.layers.length, next.s.layers.length); j++) {
                const a = s.layers[j],
                    b = next.s.layers[j];
                if (!a || !b) attrs.add(a ? 'layer removed' : 'layer added');
                else for (const field of fields(a, b)) attrs.add(field);
            }
            touched.push('layers (' + [...attrs].join(', ') + ')');
        }
        if (touched.length) changes.push(s.name + ' · ' + touched.join(', '));
    }
    for (const [id, { s }] of right) if (!left.has(id)) changes.push('Added ' + s.name);
    return changes;
}

export async function compareVersions(
    db: { versions: VersionsCollection; commits: CommitsCollection },
    repo: Repository,
    from: number,
    to: number,
    path?: string
) {
    const [a, b] = await Promise.all([
        db.versions.numbered(repo.id, from),
        db.versions.numbered(repo.id, to)
    ]);
    if (!a || !b) throw new WorkspaceError('Choose two saved versions in this project.', 404);
    const git = await compareSavedCode(repo, a, b, path);
    if ('before' in git) return git;
    const changes: { format: string; items: string[] }[] = [];
    const common = new Set<string>();
    let uncertain = false;
    let conflicts = git.conflicts.length;
    for (const stage of new Set([...a.snapshots, ...b.snapshots].map((s) => s.stageId))) {
        const l = a.snapshots.find((s) => s.stageId === stage),
            r = b.snapshots.find((s) => s.stageId === stage);
        if (!l || !r) {
            changes.push({ format: stage, items: [l ? 'Format removed' : 'Format added'] });
            uncertain = true;
            continue;
        }
        const [left, right, graph] = await Promise.all([
            db.commits.findById(l.commitId),
            db.commits.findById(r.commitId),
            db.commits.snapshotGraph(repo.id, stage)
        ]);
        if (!left || !right || !matchesSnapshot(a, left) || !matchesSnapshot(b, right))
            throw new WorkspaceError('A saved format is unavailable.', 409);
        const items = slideChanges(left.content.slides, right.content.slides);
        if (items.length) changes.push({ format: stage, items });
        const split = divergence(graph, l.commitId, r.commitId);
        if (!split.known || !split.base) {
            uncertain = true;
            continue;
        }
        const base = await db.commits.findById(split.base);
        if (!base?.versionId) {
            uncertain = true;
            continue;
        }
        common.add(base.versionId);
        conflicts += mergeSlides(base.content.slides, left.content.slides, right.content.slides, {})
            .conflicts.length;
    }
    const ancestor = common.size === 1 ? (await db.versions.findByIds([...common]))[0] : undefined;
    const base = ancestor?.projectId === repo.id ? ancestor.configuration?.value : undefined;
    const settings =
        a.configuration && b.configuration
            ? fields(a.configuration.value, b.configuration.value)
            : null;
    if (!settings || !base) uncertain = true;
    else if (a.configuration && b.configuration)
        conflicts += mergeSettings(base, a.configuration.value, b.configuration.value).conflicts
            .length;
    return { changes, files: git.files, settings, conflicts, uncertain };
}
