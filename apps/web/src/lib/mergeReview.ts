/** Keep object keys such as paths out of Mongo field names. */
export type ReviewChoice = { key: string; side: 'main' | 'branch' } | { key: string; text: string };
export type ReviewState = {
    revision: number;
    state: 'open' | 'merged';
    by: string;
    choices: ReviewChoice[];
    versionId?: string;
};
export type ConflictValues = { base: string; main: string; branch: string };
export type ConflictItem = {
    key: string;
    what: string;
    values?: ConflictValues;
    file?: ConflictValues & { combined: string };
};
export function conflictValues(base: unknown, main: unknown, branch: unknown): ConflictValues {
    const show = (v: unknown) => {
        if (v === undefined) return 'Removed';
        if (v === null) return 'None';
        const value =
            typeof v === 'object' && 'textHtml' in v
                ? String(v.textHtml).replace(/<[^>]*>/g, '')
                : typeof v === 'string'
                  ? v
                  : JSON.stringify(v);
        return value.length > 240 ? value.slice(0, 237) + '…' : value;
    };
    return { base: show(base), main: show(main), branch: show(branch) };
}

export type Part = string | { main: string; branch: string };
/** Only split unambiguous markers produced by Git. Preserve every other byte, including CRLF. */
export function conflictParts(text: string): Part[] {
    const parts: Part[] = [];
    let side: 'main' | 'branch' | undefined;
    let block = { main: '', branch: '' };
    for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
        if (/^<<<<<<< [0-9a-f]{40}\r?\n$/.test(line) && !side) {
            side = 'main';
            block = { main: '', branch: '' };
        } else if (/^=======\r?\n$/.test(line) && side === 'main') {
            side = 'branch';
        } else if (/^>>>>>>> [0-9a-f]{40}\r?\n?$/.test(line) && side === 'branch') {
            parts.push(block);
            side = undefined;
        } else if (/^(?:<<<<<<<|=======|>>>>>>>)/.test(line)) return [];
        else if (side) block[side] += line;
        else if (typeof parts.at(-1) === 'string')
            parts[parts.length - 1] = (parts.at(-1) as string) + line;
        else parts.push(line);
    }
    return side ? [] : parts;
}
export function assemble(parts: Part[], choices: Record<number, 'main' | 'branch'>) {
    if (
        !parts.some((p) => typeof p !== 'string') ||
        parts.some((p, i) => typeof p !== 'string' && !choices[i])
    )
        return;
    return parts.map((p, i) => (typeof p === 'string' ? p : p[choices[i]!])).join('');
}
