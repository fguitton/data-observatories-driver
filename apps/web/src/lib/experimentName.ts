/**
 * A suggested name for a new experiment: the person's name, then "idea", numbered past any
 * experiment that already has it. Uses only letters, digits and dashes, so Git accepts it.
 */
export function suggestExperimentName(
    person: { name?: string | null; email: string } | null,
    taken: readonly string[]
): string {
    const slug = (text: string) =>
        text
            .normalize('NFKD')
            .replace(/[̀-ͯ]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 40);
    const who = slug(person?.name?.trim() || '') || slug(person?.email.split('@')[0] ?? '');
    const base = (who ? who + '/' : '') + 'idea';
    const used = new Set(taken.map((name) => name.toLowerCase()));
    if (!used.has(base)) return base;
    for (let n = 2; ; n++) if (!used.has(base + '-' + n)) return base + '-' + n;
}
