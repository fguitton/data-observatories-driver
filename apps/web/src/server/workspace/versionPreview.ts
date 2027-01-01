import {
    matchesSnapshot,
    type VersionsCollection,
    type CommitsCollection
} from '@repo/db/collections';
import type { CommitDocument } from '@repo/db/documents';
import type { StageLayout } from '@repo/db/schema';

import { compareSavedCode } from './git';
import { digest, WorkspaceError, type Repository } from './store';

type Slide = CommitDocument['content']['slides'][number];
type Db = { versions: VersionsCollection; commits: CommitsCollection };
const num = (v: unknown, fallback = 0) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(-100000, Math.min(100000, v)) : fallback;
const color = (s: unknown, fallback: string) =>
    typeof s === 'string' && /^#(?:[\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i.test(s) ? s : fallback;
const text = (value: unknown) =>
    (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : ''
    )
        .slice(0, 2048)
        .replace(/<[^>]*>/g, ' ')
        .replace(/\p{Cc}/gu, (character) => (character.charCodeAt(0) < 32 ? ' ' : character))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');

/** A safe layout proof. Do not open author URLs, pass HTML to librsvg, or run draft
 * programs to illustrate a historical version. Media and dynamic regions are labelled. */
export async function layoutStill(slide: Slide, layout: StageLayout) {
    const w = layout.columns * layout.screenWidth,
        h = layout.rows * layout.screenHeight;
    const scale = Math.min(400 / w, 224 / h);
    const width = Math.max(1, Math.round(w * scale)),
        height = Math.max(1, Math.round(h * scale));
    const background =
        slide.program?.kind === 'builtin'
            ? color(slide.program.backgroundColor, '#101722')
            : '#101722';
    const layers = slide.layers
        .slice(0, 512)
        .map((layer) => ({
            layer,
            c:
                layer.config && typeof layer.config === 'object' && !Array.isArray(layer.config)
                    ? layer.config
                    : {}
        }))
        .filter(({ c }) => c.visible !== false)
        .sort((a, b) => num(a.c.zIndex) - num(b.c.zIndex));
    const items = layers.map(({ layer: l, c }) => {
        const x = num(c.cx),
            y = num(c.cy),
            a = Math.abs(num(c.width)),
            b = Math.abs(num(c.height));
        const group =
            '<g transform="translate(' +
            x +
            ' ' +
            y +
            ') rotate(' +
            num(c.rotation) +
            ') scale(' +
            num(c.scaleX, 1) +
            ' ' +
            num(c.scaleY, 1) +
            ')">';
        const rect = 'x="' + -a / 2 + '" y="' + -b / 2 + '" width="' + a + '" height="' + b + '"';
        const style =
            'fill="' +
            color(l.fill, 'none') +
            '" stroke="' +
            color(l.strokeColor, 'none') +
            '" stroke-width="' +
            Math.abs(num(l.strokeWidth)) +
            '"';
        if (l.type === 'shape')
            return (
                group +
                (l.shape === 'oval'
                    ? '<ellipse rx="' + a / 2 + '" ry="' + b / 2 + '" '
                    : '<rect ' + rect + ' ') +
                style +
                '/></g>'
            );
        if (l.type === 'line' && Array.isArray(l.line))
            return (
                group +
                '<polyline points="' +
                l.line
                    .slice(0, 2048)
                    .map((p) => num(p))
                    .join(' ') +
                '" ' +
                style +
                '/></g>'
            );
        const title = l.type === 'text' ? text(l.textHtml) : text(c.label ?? l.type);
        const size = Math.max(
            1,
            Math.min(b * 0.55, a / Math.max(2, title.length * 0.57), h * 0.09)
        );
        return (
            group +
            (l.type === 'text' ? '' : '<rect ' + rect + ' fill="#293a50" stroke="#617d9b"/>') +
            '<text text-anchor="middle" y="' +
            size * 0.35 +
            '" fill="white" font-size="' +
            size +
            '">' +
            title +
            '</text></g>'
        );
    });
    const program =
        slide.program?.kind === 'slide'
            ? '<text x="50%" y="50%" fill="#91b6d9" font-size="' +
              h * 0.09 +
              '" text-anchor="middle">' +
              text(slide.program.name) +
              '</text>'
            : '';
    const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="' +
        width +
        '" height="' +
        height +
        '" viewBox="0 0 ' +
        w +
        ' ' +
        h +
        '"><rect width="100%" height="100%" fill="' +
        background +
        '"/>' +
        program +
        items.join('') +
        '</svg>';
    const { default: sharp } = await import('sharp');
    const bytes = await sharp(Buffer.from(svg), { limitInputPixels: 400 * 224 })
        .webp({ quality: 83 })
        .toBuffer();
    return 'data:image/webp;base64,' + bytes.toString('base64');
}

export function slideSummary(previous: Slide[], next: Slide[]) {
    const prior = new Map(previous.map((s, i) => [s.id, { s, i }]));
    const changes = { added: 0, removed: 0, edited: 0 };
    for (const [i, s] of next.entries()) {
        const p = prior.get(s.id);
        if (!p) changes.added++;
        else if (p.i !== i || JSON.stringify(p.s) !== JSON.stringify(s)) changes.edited++;
        prior.delete(s.id);
    }
    changes.removed = prior.size;
    return changes;
}

function cachedLayout(
    db: Db,
    project: string,
    s: Slide,
    layout: StageLayout,
    source: string | null
) {
    const key = digest(
        JSON.stringify(['layout1', layout, s, s.program?.kind === 'slide' ? source : null])
    );
    return db.versions.derivative(project, key, () => layoutStill(s, layout));
}

// Opportunistic work stays bounded. Evicted entries, interrupted captures and older
// installations use exactly the same content-addressed path when a reader opens them.
const pending = new Set<string>();
let running = false;
export function scheduleFigures(id: string) {
    void import('../capture/schedule')
        .then((m) => m.scheduleVersion(id))
        .catch(() => console.warn('[Capture] Could not queue saved slides'));
    if (pending.size >= 24) return;
    pending.add(id);
    if (!running) void drain();
}
async function drain() {
    running = true;
    try {
        while (pending.size) {
            const id = pending.values().next().value!;
            pending.delete(id);
            try {
                const { dbCol } = await import('../collections');
                const v = await dbCol.versions.findById(id);
                if (!v) continue;
                const project = await dbCol.projects.findById(v.projectId);
                if (!project || project.deletedAt) continue;
                for (const link of v.snapshots) {
                    const layout = project.stages.find(
                        (stage) => stage.id === link.stageId
                    )?.layout;
                    const row = layout && (await dbCol.commits.findById(link.commitId));
                    if (!layout || !row || !matchesSnapshot(v, row)) continue;
                    for (const slide of row.content.slides)
                        await cachedLayout(dbCol, project.id, slide, layout, v.sourceCommit);
                }
            } catch (error) {
                console.warn('[Versions] Layout capture deferred', error);
            }
        }
    } finally {
        running = false;
    }
}

export async function versionPreview(
    db: Db,
    repo: Repository,
    number: number,
    format: string,
    layout: StageLayout,
    offset: number,
    includeSource: boolean,
    read?: typeof import('../capture/read').historyImage
) {
    const v = await db.versions.numbered(repo.id, number);
    const link = v?.snapshots.find((l) => l.stageId === format);
    if (!v || !link) throw new WorkspaceError('This version has no snapshot for this format.', 404);
    const saved = await db.commits.findById(link.commitId);
    if (!saved || !matchesSnapshot(v, saved))
        throw new WorkspaceError('Cannot verify the saved slides.', 409);
    const parent = saved.parentId ? await db.commits.findById(saved.parentId) : null;
    const prior =
        parent?.projectId === repo.id && parent.stageId === format && parent.versionId
            ? await db.versions.findById(parent.versionId)
            : null;
    const base = parent && prior && matchesSnapshot(prior, parent) ? prior : null;
    const slides = saved.content.slides;
    const changes =
        base && parent
            ? slideSummary(parent.content.slides, slides)
            : !saved.parentId
              ? slideSummary([], slides)
              : null;
    const previews = [];
    for (const s of slides.slice(offset, offset + 4)) {
        const still = await read?.(repo, saved.id, s.id).catch(() => undefined);
        if (still?.status === 'missing' && s === slides[offset]) scheduleFigures(v.id);
        const image = still?.image ?? (await cachedLayout(db, repo.id, s, layout, v.sourceCommit));
        previews.push({
            id: s.id,
            name: s.name,
            image,
            rendered: !!still?.image,
            updated: still?.updated,
            source: still?.source,
            pending: !!still && ['queued', 'running', 'missing'].includes(still.status)
        });
    }
    let source: string | null = null;
    if (
        includeSource &&
        v.build.status !== 'historical' &&
        (!saved.parentId || base) &&
        base?.build.status !== 'historical'
    ) {
        const previous = base ?? { branch: '', sourceCommit: null };
        if (previous.sourceCommit === v.sourceCommit)
            source = v.sourceCommit ? 'Code unchanged' : 'No code';
        else
            source = await db.versions
                .derivative(
                    repo.id,
                    digest(JSON.stringify(['source1', previous.sourceCommit, v.sourceCommit])),
                    async () => {
                        const diff = await compareSavedCode(repo, previous, v, undefined, true);
                        if (!diff.files) throw new WorkspaceError('Code summary unavailable', 409);
                        const files = diff.files;
                        return (
                            files.length +
                            ' file' +
                            (files.length === 1 ? '' : 's') +
                            ' · +' +
                            files.reduce((n, f) => n + (f.added ?? 0), 0) +
                            ' / −' +
                            files.reduce((n, f) => n + (f.removed ?? 0), 0)
                        );
                    }
                )
                .catch(() => null);
    }
    return { changes, source, previews, total: slides.length };
}
