import { z } from '~/lib/zod';

/**
 * A person's preferences, stored on their account so they follow them between machines
 * (decision 105): the theme, simple choices such as a list's view or sort, and the sizes of
 * resizable panels. Panel sizes depend on the screen, so they are kept per size class: a laptop and
 * a large monitor each keep their own.
 *
 * This module owns the shape and every limit; the server validates the whole stored record with it.
 */
export const PREFERENCE_LIMITS = {
    /** Distinct choices (view, sort, hidden panels and the like). */
    choices: 64,
    /** Characters in one choice's value; a table's columns are the largest. */
    valueChars: 2000,
    /** Remembered panel groups in one size class. */
    groups: 32,
    /** Panels in one group. */
    panels: 8,
    /** Characters in a choice, group or panel name. */
    nameChars: 96,
    /** The stored record as JSON, in characters. */
    recordChars: 32_768
} as const;

/**
 * Window size classes by width in CSS pixels, smallest first, each with its lower bound. Panel
 * sizes are remembered per class.
 */
export const SIZE_CLASSES = [
    ['compact', 0],
    ['medium', 768],
    ['wide', 1280],
    ['large', 1920]
] as const;
export type SizeClass = (typeof SIZE_CLASSES)[number][0];

/** The size class of a window this many CSS pixels wide. */
export function sizeClassOf(width: number): SizeClass {
    let found: SizeClass = SIZE_CLASSES[0][0];
    for (const [name, from] of SIZE_CLASSES) if (width >= from) found = name;
    return found;
}

export const THEMES = ['light', 'dark', 'system'] as const;
export type Theme = (typeof THEMES)[number];

// Names become stored field names: no dots or dollar signs.
const name = z
    .string()
    .max(PREFERENCE_LIMITS.nameChars)
    .regex(/^[a-z][a-z0-9-]*(:[a-z0-9-]+)*(,[a-z0-9-]+)*$/);
const layout = z
    .record(name, z.number().min(0).max(100))
    .refine((value) => Object.keys(value).length <= PREFERENCE_LIMITS.panels, 'Too many panels');
const sizeClass = z.enum(SIZE_CLASSES.map(([n]) => n) as [SizeClass, ...SizeClass[]]);

export const AccountPreferences = z
    .object({
        theme: z.enum(THEMES).default('system'),
        choices: z
            .record(name, z.string().max(PREFERENCE_LIMITS.valueChars))
            .refine(
                (value) => Object.keys(value).length <= PREFERENCE_LIMITS.choices,
                'Too many choices'
            )
            .default({}),
        panes: z
            .partialRecord(
                sizeClass,
                z
                    .record(name, layout)
                    .refine(
                        (value) => Object.keys(value).length <= PREFERENCE_LIMITS.groups,
                        'Too many panel groups'
                    )
            )
            .default({})
    })
    .strict()
    .refine(
        (value) => JSON.stringify(value).length <= PREFERENCE_LIMITS.recordChars,
        'Preferences are too large'
    );
export type AccountPreferences = z.infer<typeof AccountPreferences>;
export const NO_PREFERENCES: AccountPreferences = { theme: 'system', choices: {}, panes: {} };

const paneChange = z.object({ sizeClass, group: name, layout: layout.nullable() }).strict();
type PaneChange = z.infer<typeof paneChange>;

/**
 * One change: a theme, choices to set (or clear with null), and panel group layouts to set (or
 * forget with null). Changes merge, so a page sends everything it has not yet delivered as one; at
 * most one layout per group and size class.
 */
export const PreferenceChange = z
    .object({
        theme: z.enum(THEMES).optional(),
        choices: z.record(name, z.string().max(PREFERENCE_LIMITS.valueChars).nullable()).optional(),
        panes: z
            .array(paneChange)
            .max(SIZE_CLASSES.length * PREFERENCE_LIMITS.groups)
            .refine(
                (panes) => new Set(panes.map(paneKey)).size === panes.length,
                'One layout per panel group'
            )
            .optional()
    })
    .strict();
export type PreferenceChange = z.infer<typeof PreferenceChange>;

function paneKey(pane: Pick<PaneChange, 'sizeClass' | 'group'>) {
    return pane.sizeClass + ' ' + pane.group;
}

/** Applies a change; the caller validates the result against `AccountPreferences`. */
export function applyPreferenceChange(
    current: AccountPreferences,
    change: PreferenceChange
): AccountPreferences {
    const choices = { ...current.choices };
    for (const [key, value] of Object.entries(change.choices ?? {}))
        if (value === null) delete choices[key];
        else choices[key] = value;
    const panes = { ...current.panes };
    for (const pane of change.panes ?? []) {
        const groups = { ...panes[pane.sizeClass] };
        if (pane.layout) groups[pane.group] = pane.layout;
        else delete groups[pane.group];
        panes[pane.sizeClass] = groups;
    }
    return { theme: change.theme ?? current.theme, choices, panes };
}

/** `earlier` followed by `later`, as one change: the later value wins for each setting. */
export function mergePreferenceChanges(
    earlier: PreferenceChange,
    later: PreferenceChange
): PreferenceChange {
    const merged: PreferenceChange = {};
    const theme = later.theme ?? earlier.theme;
    if (theme) merged.theme = theme;
    if (earlier.choices || later.choices) merged.choices = { ...earlier.choices, ...later.choices };
    if (earlier.panes || later.panes) {
        const panes = new Map<string, PaneChange>();
        for (const pane of [...(earlier.panes ?? []), ...(later.panes ?? [])])
            panes.set(paneKey(pane), pane);
        merged.panes = [...panes.values()];
    }
    return merged;
}

/**
 * What remains of `pending` once `delivered` is stored: every setting changed again since. A
 * setting is delivered when the stored value equals the pending one.
 */
export function undeliveredPart(
    pending: PreferenceChange,
    delivered: PreferenceChange
): PreferenceChange | null {
    const rest: PreferenceChange = {};
    if (pending.theme && pending.theme !== delivered.theme) rest.theme = pending.theme;
    const choices = Object.entries(pending.choices ?? {}).filter(
        ([key, value]) => delivered.choices?.[key] !== value
    );
    if (choices.length) rest.choices = Object.fromEntries(choices);
    const sent = new Map((delivered.panes ?? []).map((pane) => [paneKey(pane), pane]));
    const panes = (pending.panes ?? []).filter((pane) => {
        const stored = sent.get(paneKey(pane));
        return !stored || JSON.stringify(stored.layout) !== JSON.stringify(pane.layout);
    });
    if (panes.length) rest.panes = panes;
    return Object.keys(rest).length ? rest : null;
}

/** A sequence is scoped to one outbox. Replays after a reload keep the same receipt. */
export const PreferenceReceipt = z.object({
    writer: z.uuid(),
    sequence: z.number().int().positive()
});
export type PreferenceReceipt = z.infer<typeof PreferenceReceipt>;
export const PreferenceRequest = z.object({
    owner: z.string(),
    receipt: PreferenceReceipt,
    change: PreferenceChange
});
