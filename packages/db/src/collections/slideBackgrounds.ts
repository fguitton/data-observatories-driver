import { type Db, type Document, ObjectId } from 'mongodb';

type Row = Record<string, unknown>;

const STYLES = ['solid', 'waves', 'particle', 'i-pattern'] as const;
type Style = (typeof STYLES)[number];
const text = (value: unknown, fallback: string) =>
    typeof value === 'string' && value.length > 0 && value.length <= 64 ? value : fallback;
const number = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === 'number' && Number.isFinite(value)
        ? Math.min(max, Math.max(min, value))
        : fallback;

/**
 * The built-in background a retired background-style layer described (decision 88). The defaults
 * are the ones that layer kind used.
 */
export function backgroundFromLayer(layer: Row) {
    return {
        kind: 'builtin' as const,
        style: STYLES.includes(layer.backgroundType as Style)
            ? (layer.backgroundType as Style)
            : 'i-pattern',
        backgroundColor: text(layer.backgroundColor, '#0a0a14'),
        atmosphereColor: text(layer.atmosphereColor, '#1a1a3a'),
        motifColor1: text(layer.motifColor1, '#2a1a4a'),
        motifColor2: text(layer.motifColor2, '#0a2a3a'),
        noiseSeed: Math.round(number(layer.noiseSeed, 0, 0, 9999)),
        speedFactor: number(layer.speedFactor, 1, 0, 20)
    };
}

/**
 * Moves a slide's background-style layer into its one background. A slide that already runs a
 * screen program keeps it; a hidden style layer is dropped.
 */
export function moveSlideBackground(slide: Row): { slide: Row; changed: boolean } {
    const layers = Array.isArray(slide?.layers) ? (slide.layers as Row[]) : [];
    const styles = layers.filter((layer) => layer?.type === 'background');
    if (!styles.length) return { slide, changed: false };
    const shown = styles.find((layer) => (layer.config as Row | undefined)?.visible !== false);
    return {
        slide: {
            ...slide,
            layers: layers.filter((layer) => layer?.type !== 'background'),
            ...(slide.program || !shown ? {} : { program: backgroundFromLayer(shown) })
        },
        changed: true
    };
}

/** The compatibility renderer can display a fallback, but persisting it may discard settings. */
function backgroundReview(slide: Row): string[] {
    const styles = (Array.isArray(slide.layers) ? slide.layers : []).filter(
        (l) => l?.type === 'background'
    );
    const reasons = new Set<string>();
    if (slide.program != null) reasons.add('existing slide program');
    if (styles.length > 1) reasons.add('multiple backgrounds');
    for (const layer of styles) {
        if (layer.config?.visible === false) reasons.add('hidden background');
        const { kind: _kind, style, ...values } = backgroundFromLayer(layer);
        for (const [key, value] of Object.entries({ backgroundType: style, ...values })) {
            if (Object.hasOwn(layer, key) && layer[key] !== value)
                reasons.add('would change ' + key);
        }
    }
    return [...reasons];
}

/**
 * The stored update that moves a commit's background-style layers into slide backgrounds, or null
 * when it has none. A rewritten working copy drops the canvas checkpoints of the slides it changed
 * and its undo history, so its canvas reseeds from the moved layers.
 */
export function moveCommitBackgrounds(doc: Document) {
    const slides = doc.content?.slides;
    if (!Array.isArray(slides)) return null;
    const changed = new Set<string>();
    const review: { slide: string; reasons: string[] }[] = [];
    const next = slides.map((slide: Row) => {
        const result = moveSlideBackground(slide);
        if (result.changed) {
            const id = String(slide.id);
            changed.add(id);
            const reasons = backgroundReview(slide);
            if (reasons.length) review.push({ slide: id, reasons });
        }
        return result.slide;
    });
    if (!changed.size) return null;
    const $set: Document = { 'content.slides': next };
    if (Array.isArray(doc.canvasCheckpoints))
        $set.canvasCheckpoints = (doc.canvasCheckpoints as { slideId: string }[]).filter(
            (checkpoint) => !changed.has(checkpoint.slideId)
        );
    return {
        slides: changed.size,
        slideIds: [...changed],
        review,
        update: {
            $set,
            ...(doc.canvasHistory !== undefined ? { $unset: { canvasHistory: '' } } : {})
        }
    };
}

export type MovedBackgrounds = {
    id: string;
    projectId: string;
    workingCopy: boolean;
    slides: number;
    action: 'moved' | 'kept' | 'review';
    slideIds: string[];
    review: { slide: string; reasons: string[] }[];
    invalidates?: { checkpoints: number; history: boolean; index: boolean };
};

/** Ids of commits that are or were published, pinned by a workspace release or bound to a wall. */
async function protectedCommits(db: Db, clearLegacyLive: boolean) {
    const ids = new Set<string>();
    const add = (id: unknown) => {
        if (typeof id === 'string' || id instanceof ObjectId) ids.add(String(id));
    };
    for await (const project of db
        .collection('projects')
        .find({}, { projection: { 'stages.publishedCommitId': 1 } }))
        for (const stage of (project.stages ?? []) as Document[]) add(stage.publishedCommitId);
    for await (const row of db.collection('commits').find(
        {
            $or: [{ releaseArtifact: { $exists: true } }, { releaseNumber: { $exists: true } }]
        },
        { projection: { _id: 1 } }
    ))
        add(row._id);
    for await (const release of db
        .collection<{ _id: string }>('workspaceReleases')
        .find({}, { projection: { _id: 1 } }))
        add(release._id);
    for await (const wall of db.collection('walls').find(
        {
            boundCommitId: { $nin: [null, ''] },
            ...(clearLegacyLive
                ? {
                      $nor: [
                          {
                              bindingRevision: { $exists: false },
                              boundProjectId: { $ne: null },
                              boundSource: 'live'
                          }
                      ]
                  }
                : {})
        },
        { projection: { boundCommitId: 1 } }
    ))
        add(wall.boundCommitId);
    // An interrupted upgrade may already have redirected a historical publication.
    // Its audit refers to the editable source, whose frozen copy is now protected.
    const frozenSources = new Set<string>();
    for await (const row of db
        .collection('commits')
        .find(
            { legacyPublishedFrom: { $type: 'string' } },
            { projection: { legacyPublishedFrom: 1 } }
        ))
        frozenSources.add(row.legacyPublishedFrom);
    for await (const audit of db
        .collection('audits')
        .find({ action: 'STAGE_PUBLISHED' }, { projection: { 'changes.publishedCommitId': 1 } }))
        if (!frozenSources.has(String(audit.changes?.publishedCommitId)))
            add(audit.changes?.publishedCommitId);
    return ids;
}

/** A compatibility view only. Do not persist this over a saved version. */
export function projectSlides(row: Document): Document {
    const version = row.content?.slideSchema;
    if (version === 2) return row;
    if (version !== undefined && version !== 1)
        throw Error('Unsupported slide schema ' + String(version));
    const plan = moveCommitBackgrounds(row);
    if (!plan) return row;
    const fields = plan.update.$set;
    const { canvasHistory: _history, canvasIndex: _index, ...rest } = row;
    return {
        ...rest,
        content: { ...row.content, slides: fields['content.slides'], slideSchema: 2 },
        ...(fields.canvasCheckpoints ? { canvasCheckpoints: fields.canvasCheckpoints } : {})
    };
}

/** Offline conversion of unambiguous working copies. All saved versions, including unaudited history, stay immutable. */
export async function moveStoredBackgrounds(
    db: Db,
    apply: boolean,
    clearLegacyLive = false,
    freezePublications: string[] = []
): Promise<MovedBackgrounds[]> {
    const commits = db.collection('commits');
    const kept = await protectedCommits(db, clearLegacyLive);
    for (const id of freezePublications) kept.delete(id);
    const moved: MovedBackgrounds[] = [];
    for await (const row of commits.find({ 'content.slides.layers.type': 'background' })) {
        const plan = moveCommitBackgrounds(row);
        if (!plan) continue;
        const id = String(row._id);
        const workingCopy = row.isMutableHead === true;
        const writable = workingCopy && !kept.has(id);
        const blocked = workingCopy && plan.review.length > 0;
        if (apply && writable && !blocked) {
            const result = await commits.updateOne(
                {
                    _id: row._id,
                    _version: 3,
                    isMutableHead: true,
                    contentRevision: row.contentRevision ?? null,
                    'content.slideSchema': { $in: [null, 1] },
                    'content.slides': row.content.slides
                },
                {
                    $set: { ...plan.update.$set, 'content.slideSchema': 2 },
                    $unset: { canvasHistory: '', canvasIndex: '' },
                    $inc: { contentRevision: 1 }
                }
            );
            if (!result.modifiedCount) throw Error('Changed or unsupported working copy ' + id);
        }
        moved.push({
            id,
            projectId: String(row.projectId),
            workingCopy,
            slides: plan.slides,
            slideIds: plan.slideIds,
            review: plan.review,
            ...(writable && !blocked
                ? {
                      invalidates: {
                          checkpoints: Array.isArray(row.canvasCheckpoints)
                              ? row.canvasCheckpoints.length -
                                plan.update.$set.canvasCheckpoints.length
                              : 0,
                          history: row.canvasHistory !== undefined,
                          index: row.canvasIndex !== undefined
                      }
                  }
                : {}),
            action: blocked ? 'review' : writable ? 'moved' : 'kept'
        });
    }
    return moved;
}
