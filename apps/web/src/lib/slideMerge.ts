import type { CommitDocument } from '@repo/db/documents';

import { canvasFields, layerFromFields } from './canvasFields';
import { conflictValues, type ConflictValues } from './mergeReview';
import type { Layer } from './types';

type Slide = CommitDocument['content']['slides'][number];
type Stored = Slide['layers'][number];

/** One thing both sides changed differently, named for a person (VER-21). */
export type SlideConflict = {
    /** Stable within a merge, so a person's choice for it can be sent back (VER-22). */
    key: string;
    slide: string;
    slideName: string;
    layer?: number;
    what: string;
    values?: ConflictValues;
};
/** Which side a person chose for each conflict, by its key: main's or the experiment's. */
export type MergeChoices = Record<string, 'main' | 'branch'>;

/** JSON with keys sorted, so the same content stored in a different key order is equal. */
function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object')
        return Object.fromEntries(
            Object.entries(value)
                .filter(([, v]) => v !== undefined)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([k, v]) => [k, canonical(v)])
        );
    return value;
}
const same = (a: unknown, b: unknown) =>
    JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
/** A slide's content without its place in the list, which every insertion renumbers. */
const content = (slide: Slide) => ({ ...slide, order: undefined });
/** The text body stays whole: its formatted state and rendered HTML are one choice. */
const TEXT = ['textState', 'textHtml', 'textFormat'];

/**
 * Three-way merge of one value: a change on one side is taken; the same change on both is
 * taken once; different changes on both sides conflict.
 */
function pick<T>(base: T, main: T, branch: T): { value: T } | { conflict: true } {
    if (same(main, branch)) return { value: main };
    if (same(base, main)) return { value: branch };
    if (same(base, branch)) return { value: main };
    return { conflict: true };
}

function fields(layer?: Stored) {
    if (!layer) return undefined;
    const all = canvasFields(layer as unknown as Layer);
    const grouped = new Map<string, unknown>();
    const text: Record<string, unknown> = {};
    for (const [key, value] of all) {
        if (TEXT.includes(key)) text[key] = value;
        else grouped.set(key, value);
    }
    if (Object.keys(text).length) grouped.set('text', text);
    return grouped;
}

const FIELD_NAMES: Record<string, string> = {
    'config.cx': 'position',
    'config.cy': 'position',
    'config.width': 'size',
    'config.height': 'size',
    'config.rotation': 'rotation',
    'config.zIndex': 'place in front or behind',
    'config.visible': 'visibility',
    'config.locked': 'lock',
    'config.label': 'name',
    'config.motion': 'motion',
    'config.filters': 'filters',
    text: 'text',
    url: 'media',
    type: 'kind'
};
function layerName(layer: Stored) {
    const label = (layer.config as { label?: string } | undefined)?.label;
    return label
        ? `layer “${label}”`
        : `${typeof layer.type === 'string' ? layer.type : 'a'} layer`;
}

function mergeLayer(
    base: Stored | undefined,
    main: Stored,
    branch: Stored,
    conflict: (what: string, field?: string, values?: ConflictValues) => void,
    choice: (field?: string) => 'main' | 'branch' | undefined
): Stored {
    const b = fields(base) ?? new Map<string, unknown>(),
        m = fields(main)!,
        x = fields(branch)!;
    const merged = new Map<string, unknown>();
    const keys = [...new Set([...b.keys(), ...m.keys(), ...x.keys()])];
    const picked = keys.map((key) => ({ key, result: pick(b.get(key), m.get(key), x.get(key)) }));
    const separate = picked.filter((entry) => 'conflict' in entry.result).length > 1;
    for (const { key, result } of picked) {
        if ('value' in result) {
            if (result.value !== undefined) merged.set(key, result.value);
            continue;
        }
        const field = separate ? key : undefined;
        const side = choice(field);
        if (!side) {
            const label = FIELD_NAMES[key] ?? key;
            conflict(
                'the ' +
                    layerName(main) +
                    '’s ' +
                    label +
                    (separate ? ' (' + key.replace(/^config\./, '') + ')' : ''),
                field,
                conflictValues(b.get(key), m.get(key), x.get(key))
            );
        }
        const value = (side === 'branch' ? x : m).get(key);
        if (value !== undefined) merged.set(key, value);
    }
    const text = merged.get('text') as Record<string, unknown> | undefined;
    merged.delete('text');
    for (const [key, value] of Object.entries(text ?? {})) merged.set(key, value);
    return layerFromFields(Number(main.numericId), merged, main as unknown as Layer) as never;
}

function layerPart(layer: number, field?: string) {
    return 'layer/' + layer + (field ? '/' + encodeURIComponent(field) : '');
}
function mergeLayers(
    base: Stored[],
    main: Stored[],
    branch: Stored[],
    conflict: (what: string, layer?: number, part?: string, values?: ConflictValues) => void,
    choice: (layer: number, field?: string) => 'main' | 'branch' | undefined
) {
    const id = (layer: Stored) => Number(layer.numericId);
    const b = new Map(base.map((l) => [id(l), l])),
        m = new Map(main.map((l) => [id(l), l])),
        x = new Map(branch.map((l) => [id(l), l]));
    let next = Math.max(0, ...[...b.keys(), ...m.keys(), ...x.keys()]) + 1;
    const result: Stored[] = [];
    for (const [key, mine] of m) {
        const theirs = x.get(key),
            original = b.get(key);
        if (!theirs) {
            // Removed on the branch: gone, unless main changed it since.
            if (!original) result.push(mine);
            else if (!same(original, mine)) {
                if (choice(key) === 'main') result.push(mine);
                else if (!choice(key))
                    conflict(
                        `the ${layerName(mine)}: removed on one side, changed on the other`,
                        key,
                        undefined,
                        conflictValues(layerName(original), layerName(mine), undefined)
                    );
            }
            continue;
        }
        if (!original && !same(mine, theirs)) {
            // Both sides added a different layer under the same number: keep both.
            result.push(mine);
            continue;
        }
        result.push(
            mergeLayer(
                original,
                mine,
                theirs,
                (what, field, values) =>
                    conflict(what, key, field ? layerPart(key, field) : undefined, values),
                (field) => choice(key, field)
            )
        );
    }
    for (const [key, theirs] of x) {
        if (m.has(key)) {
            if (!b.has(key) && !same(m.get(key), theirs))
                result.push({ ...theirs, numericId: next++ });
            continue;
        }
        const original = b.get(key);
        if (!original) result.push(theirs);
        else if (!same(original, theirs)) {
            if (choice(key) === 'branch') result.push(theirs);
            else if (!choice(key))
                conflict(
                    `the ${layerName(theirs)}: removed on one side, changed on the other`,
                    key,
                    undefined,
                    conflictValues(layerName(original), undefined, layerName(theirs))
                );
        }
    }
    return result.sort((p, q) => id(p) - id(q));
}

/** Main's order, with each slide only the branch added placed after the slide it follows there. */
function order(main: string[], branch: string[], kept: Set<string>) {
    const result = main.filter((id) => kept.has(id));
    for (const [index, id] of branch.entries()) {
        if (!kept.has(id) || result.includes(id)) continue;
        const before = branch
            .slice(0, index)
            .reverse()
            .find((other) => result.includes(other));
        result.splice(before ? result.indexOf(before) + 1 : 0, 0, id);
    }
    return result;
}

/**
 * Merges the branch's slides into main's, field by field, against the version they both started
 * from (VER-21). Slides match by id and layers by number; a change on one side merges silently,
 * and only the same thing changed differently on both sides is a conflict, unless `choices` says
 * which side to keep for it (VER-22). Main is not written here: the caller writes the result only
 * when there are no conflicts left.
 */
export function mergeSlides(
    base: Slide[] | null,
    main: Slide[],
    branch: Slide[],
    choices: MergeChoices = {}
) {
    const conflicts: SlideConflict[] = [];
    const b = new Map((base ?? []).map((s) => [s.id, s])),
        m = new Map(main.map((s) => [s.id, s])),
        x = new Map(branch.map((s) => [s.id, s]));
    const merged = new Map<string, Slide>();
    const sorted = (slides: Slide[]) => [...slides].sort((p, q) => p.order - q.order);
    const names = new Map(
        [...sorted(branch), ...sorted(main)].map((s, i) => [s.id, s.name || 'Slide ' + (i + 1)])
    );
    for (const id of new Set([...m.keys(), ...x.keys(), ...b.keys()])) {
        const mine = m.get(id),
            theirs = x.get(id),
            original = b.get(id);
        const keyOf = (part?: string) => id + (part ? '/' + part : '');
        const conflict = (what: string, layer?: number, part?: string, values?: ConflictValues) =>
            conflicts.push({
                key: keyOf(part ?? (layer !== undefined ? 'layer/' + layer : undefined)),
                slide: id,
                slideName: names.get(id) ?? 'A slide',
                what,
                values,
                ...(layer !== undefined ? { layer } : {})
            });
        const chosen = <T>(part: string | undefined, onMain: T, onBranch: T) => {
            const choice = choices[keyOf(part)];
            return choice ? { value: choice === 'main' ? onMain : onBranch } : null;
        };
        if (!mine || !theirs) {
            const kept = mine ?? theirs;
            if (!kept) continue;
            if (!original) merged.set(id, kept);
            else if (!same(content(original), content(kept))) {
                const choice = chosen(undefined, mine, theirs);
                if (!choice)
                    conflict(
                        'the slide: deleted on one side, changed on the other',
                        undefined,
                        undefined,
                        conflictValues(original.name, mine?.name, theirs?.name)
                    );
                else if (choice.value) merged.set(id, choice.value);
            }
            continue;
        }
        const picked = <T>(part: string, base: T, a: T, b: T) => {
            const result = pick(base, a, b);
            return 'conflict' in result ? (chosen(part, a, b) ?? result) : result;
        };
        const name = picked<string>('name', original?.name ?? mine.name, mine.name, theirs.name);
        let program = picked('background', original?.program, mine.program, theirs.program);
        const before = original?.program,
            left = mine.program,
            right = theirs.program;
        if (
            'conflict' in program &&
            before?.kind === 'slide' &&
            left?.kind === 'slide' &&
            right?.kind === 'slide' &&
            before.name === left.name &&
            left.name === right.name
        ) {
            const resolve = <T>(field: string, label: string, base: T, a: T, b: T) => {
                const part = 'background/' + field;
                const result = picked(part, base, a, b);
                if ('value' in result) return result.value;
                conflict(label, undefined, part, conflictValues(base, a, b));
                return a;
            };
            const params = new Map<string, string | boolean | number>();
            const keys = new Set(
                [before, left, right].flatMap((p) => Object.keys(p.parameters ?? {}))
            );
            for (const key of keys) {
                const value = resolve(
                    'parameter/' + encodeURIComponent(key),
                    'background parameter “' + key + '”',
                    before.parameters?.[key],
                    left.parameters?.[key],
                    right.parameters?.[key]
                );
                if (value !== undefined) params.set(key, value);
            }
            const cue = resolve('cue', 'background cue', before.cue, left.cue, right.cue);
            const restart = resolve(
                'restart',
                'background restart',
                before.restart,
                left.restart,
                right.restart
            );
            program = {
                value: {
                    kind: 'slide',
                    name: left.name,
                    ...(params.size ? { parameters: Object.fromEntries(params) } : {}),
                    ...(cue !== undefined ? { cue } : {}),
                    ...(restart !== undefined ? { restart } : {})
                }
            };
        }
        if ('conflict' in name)
            conflict(
                'its name',
                undefined,
                'name',
                conflictValues(original?.name, mine.name, theirs.name)
            );
        if ('conflict' in program)
            conflict(
                'its background',
                undefined,
                'background',
                conflictValues(before, left, right)
            );
        merged.set(id, {
            ...mine,
            name: 'value' in name ? name.value : mine.name,
            ...('value' in program
                ? program.value === undefined
                    ? { program: undefined }
                    : { program: program.value }
                : {}),
            layers: mergeLayers(
                original?.layers ?? [],
                mine.layers,
                theirs.layers,
                conflict,
                (layer, field) => choices[keyOf(layerPart(layer, field))]
            )
        });
    }
    const ids = order(
        sorted(main).map((s) => s.id),
        sorted(branch).map((s) => s.id),
        new Set(merged.keys())
    );
    const slides = ids.map((id, index) => {
        const slide = { ...merged.get(id)!, order: index };
        if (slide.program === undefined) delete slide.program;
        return slide;
    });
    return { slides, conflicts };
}
