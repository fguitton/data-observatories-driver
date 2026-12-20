import { type Db, type Document, ObjectId } from 'mongodb';

import type { SignageSlideshowDocument } from '../documents';
import { stageLayoutsEqual } from '../schema';
import { LayerSchema, slideMeta } from '../slideSchema';
import type { PublicDoc } from './_base';
import { projectSlides } from './slideBackgrounds';
import { commitStage, migrateProjectV1ToV2 } from './stageMigrations';

/** Only IDs and flags, never canvases. Traverse iteratively for long histories. */
export async function inspectHistory(db: Db, failures: string[]) {
    const formats = new Map<string, Set<string>>();
    for await (const raw of db
        .collection('projects')
        .find({}, { projection: { _version: 1, stages: 1 } })) {
        const project = (raw._version ?? 0) < 2 ? migrateProjectV1ToV2(raw) : raw;
        formats.set(
            String(raw._id),
            new Set((project.stages ?? []).map((item: Document) => item.id))
        );
    }
    const graph = new Map<string, Document>();
    const warnings: string[] = [];
    for await (const row of db.collection('commits').find(
        {},
        {
            projection: {
                projectId: 1,
                stageId: 1,
                isMutableHead: 1,
                isAutoSave: 1,
                parentId: 1,
                mergeParentId: 1
            }
        }
    )) {
        if (!formats.get(String(row.projectId))?.has(commitStage(row)))
            failures.push(
                'Unknown commit format on ' + String(row._id) + ' in ' + String(row.projectId)
            );
        graph.set(String(row._id), row);
    }
    const visited = new Set<string>();
    const visiting = new Set<string>();
    for (const root of graph.keys()) {
        if (visited.has(root)) continue;
        const stack = [{ id: root, exit: false }];
        while (stack.length) {
            const { id, exit } = stack.pop()!;
            if (exit) {
                visited.add(id);
                visiting.delete(id);
                continue;
            }
            if (visited.has(id)) continue;
            if (visiting.has(id)) {
                failures.push('Cycle in visual history at ' + id);
                continue;
            }
            visiting.add(id);
            stack.push({ id, exit: true });
            const row = graph.get(id)!;
            for (const ref of [row.parentId, row.mergeParentId]) {
                if (ref == null) continue;
                const key = String(ref),
                    parent = graph.get(key);
                if (!parent) {
                    failures.push('Missing parent ' + key + ' on ' + id);
                    continue;
                }
                if (
                    String(parent.projectId) !== String(row.projectId) ||
                    commitStage(parent) !== commitStage(row)
                ) {
                    failures.push('Parent from a different project or format on ' + id);
                    continue;
                }
                if (parent.isMutableHead || parent.isAutoSave)
                    warnings.push('Review legacy ancestry on ' + id + ' via ' + key);
                stack.push({ id: key, exit: false });
            }
        }
    }
    return warnings;
}

/** Mirror the runner's published-format lookup using projections with no read-time writes. */
export async function inspectSignage(
    db: Db,
    loops: AsyncIterable<PublicDoc<SignageSlideshowDocument>>,
    freezePublications: string[] = []
) {
    const warnings: string[] = [],
        review: string[] = [];
    const walls = new Map<string, Document>();
    for await (const row of db
        .collection('walls')
        .find({}, { projection: { wallId: 1, layoutTemplate: 1 } }))
        walls.set(row.wallId, row);
    for await (const loop of loops) {
        const targets = new Set(loop.schedule.flatMap((s) => s.wallIds));
        const invalid = [...targets].filter((id) => {
            const wall = walls.get(id);
            return (
                !wall ||
                (wall.layoutTemplate &&
                    (!loop.layout || !stageLayoutsEqual(wall.layoutTemplate, loop.layout)))
            );
        });
        let playable = 0;
        for (const entry of loop.entries) {
            const id = entry?.projectId;
            const row =
                id && ObjectId.isValid(id)
                    ? await db
                          .collection('projects')
                          .findOne(
                              { _id: new ObjectId(id), deletedAt: null },
                              { projection: { _version: 1, stages: 1, publishedCommitId: 1 } }
                          )
                    : null;
            if (!row || !loop.layout) continue;
            const project = (row._version ?? 0) < 2 ? migrateProjectV1ToV2(row) : row;
            const stages =
                project.stages?.filter(
                    (stage: Document) =>
                        !stage.archivedAt &&
                        stage.layout &&
                        stageLayoutsEqual(stage.layout, loop.layout)
                ) ?? [];
            const stage = stages[0];
            const published = String(stage?.publishedCommitId);
            if (stages.length !== 1 || !ObjectId.isValid(published)) continue;
            const found = await db.collection('commits').findOne(
                {
                    _id: new ObjectId(published),
                    projectId: row._id,
                    'content.slides.id': entry.slideId,
                    ...(freezePublications.includes(published)
                        ? {}
                        : { isMutableHead: { $ne: true } }),
                    isAutoSave: { $ne: true }
                },
                { projection: { stageId: 1 } }
            );
            if (found && commitStage(found) === stage.id) playable++;
        }
        if (
            invalid.length ||
            playable !== loop.entries.length ||
            (loop.enabled && targets.size && !playable)
        ) {
            const messages =
                loop.enabled && targets.size && (!playable || invalid.length === targets.size)
                    ? review
                    : warnings;
            messages.push(
                'Loop ' +
                    loop.id +
                    ' has ' +
                    playable +
                    '/' +
                    loop.entries.length +
                    ' playable entries. Unavailable displays: ' +
                    (invalid.join(', ') || 'none')
            );
        }
    }
    return { warnings, review };
}

/** Stream one commit at a time. Never write parsed defaults back over stored content. */
export async function inspectSlides(db: Db, failures: string[]) {
    for await (const row of db
        .collection('commits')
        .find({}, { projection: { content: 1, projectId: 1, contentRevision: 1 } })) {
        const where = 'commit ' + String(row._id) + ' in ' + String(row.projectId);
        if (
            row.contentRevision !== undefined &&
            (!Number.isSafeInteger(row.contentRevision) ||
                row.contentRevision < 0 ||
                row.contentRevision >= Number.MAX_SAFE_INTEGER)
        )
            failures.push('Invalid content revision on ' + where);
        const slides = row.content?.slides;
        if (!Array.isArray(slides) || slides.some((s) => !s || !Array.isArray(s.layers))) {
            failures.push('Invalid slide list on ' + where);
            continue;
        }
        const ids = new Set<string>();
        for (const [index, slide] of slides.entries()) {
            const at = where + ' slide ' + (slide.id || '#' + index);
            if (!slide.id || ids.has(slide.id))
                failures.push('Missing or duplicate slide on ' + at);
            ids.add(slide.id);
            if (!slideMeta.safeParse(slide).success)
                failures.push('Invalid slide metadata or program on ' + at);
        }
        if (![undefined, 1, 2].includes(row.content.slideSchema)) continue;
        for (const slide of projectSlides(row).content.slides) {
            const seen = new Set<number>();
            for (const [index, layer] of slide.layers.entries()) {
                const at = where + ' slide ' + slide.id + ' layer ' + index;
                const result = LayerSchema.safeParse(layer);
                if (!result.success)
                    failures.push(
                        (layer?.type === 'graph' ? 'Retired graph placeholder' : 'Invalid layer') +
                            ' on ' +
                            at
                    );
                else if (seen.has(result.data.numericId))
                    failures.push('Duplicate layer ID on ' + at);
                else seen.add(result.data.numericId);
            }
        }
    }
}
