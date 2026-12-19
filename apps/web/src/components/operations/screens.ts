/** A screen of a display, by its position (column and row from 0). */
export type Position = { c: number; r: number };
/** A connected screen as the display's presence reports it. */
export type Connected = { col: number; row: number; since: number };

/** How long a reload waits for its screens to rejoin before saying they have not (OPS-20). */
export const RECOVERY_MS = 30_000;

/** Screens are numbered row by row from the top left, from 1. */
export const screenNumber = ({ c, r }: Position, columns: number) => r * columns + c + 1;

/** "Screen 4", "Screens 4 and 7", "Screens 1, 2 and 5". */
export function screensNamed(numbers: readonly number[]) {
    const sorted = [...numbers].sort((a, b) => a - b);
    if (sorted.length === 1) return `Screen ${sorted[0]}`;
    return `Screens ${sorted.slice(0, -1).join(', ')} and ${sorted.at(-1)}`;
}

/**
 * What a reload does to the room, said before it runs: one screen reloads while the others keep
 * showing, or every connected screen goes dark for a few seconds.
 */
export function reloadConsequence(target: number | null, connected: number) {
    if (target === null)
        return `${connected === 1 ? 'Its connected screen reloads' : `All ${connected} connected screens reload`} at once. The room sees ${connected === 1 ? 'it' : 'them'} go dark for a few seconds, then ${connected === 1 ? 'it rejoins' : 'they rejoin'} what the display shows.`;
    const others = connected - 1;
    return `Screen ${target} goes dark for a few seconds while its page reloads, then rejoins what the display shows.${others > 0 ? ` The other ${others === 1 ? 'connected screen keeps' : `${others} connected screens keep`} showing.` : ''}`;
}

/** A reload being checked: which screens were asked, and when (on the server's clock). */
export type Reload = { targets: Position[]; at: number; started: number };

/**
 * The recovery check (OPS-20): a screen rejoined once a page at its position connected after the
 * reload was sent. The page that was there before does not count, so a screen that never went
 * away is not taken for one that came back. `done` once every screen rejoined or the time is up.
 */
export function recoveryOf(reload: Reload, screens: readonly Connected[], now: number) {
    const rejoined = reload.targets.filter((target) =>
        screens.some((s) => s.col === target.c && s.row === target.r && s.since > reload.at)
    );
    const waiting = reload.targets.filter((target) => !rejoined.includes(target));
    const timedOut = now - reload.started >= RECOVERY_MS;
    return { rejoined, waiting, done: !waiting.length || timedOut };
}

/** What Identify says once the screens answered (OPS-19). */
export function identifyText(
    wallName: string,
    target: number | null,
    silent: readonly number[],
    total: number
) {
    if (target !== null)
        return silent.length
            ? `Screen ${target} did not reply. It is not connected, or its page could not show its number.`
            : `Screen ${target} shows its number for 30 s.`;
    if (silent.length === total)
        return `No screen of ${wallName} replied. They are not connected, or their pages could not show their numbers.`;
    return `${wallName}’s screens show their numbers for 30 s.${silent.length ? ` ${screensNamed(silent)} did not reply.` : ''}`;
}
