import type { WallScreenCounts } from '~/server/cluster/presence';

export type AttentionItem = {
    id: string;
    /** The Operations group it belongs to, whose rail item counts it (OPS-72); Facility if unset. */
    group?: 'facility' | 'content' | 'execution' | 'activity';
    level: 'error' | 'warn' | 'info';
    /** Since when, where Vizzy knows it: "The oldest failed" and a time, said as "2 days ago". */
    since?: { text: string; at: number };
    title: string;
    body: string;
    /** Where the person goes to act on it. */
    to?: { to: string; params?: Record<string, string>; search?: Record<string, string> };
    action?: string;
    /** Run the check again (programmable services). */
    recheck?: boolean;
    /** Mark it as seen, which clears it (lost audit entries). */
    clear?: boolean;
};

type WallScreens = {
    wallId: string;
    name?: string | null;
    boundProjectId?: string | null;
    presenceUnknownSince?: number | null;
    /** Screens not connected that someone reported to the facility team (OPS-28). */
    reported?: number;
    screens: WallScreenCounts;
};

/**
 * A wall whose screens are not all connected, counted across the cluster (decision 95). While a
 * gateway has not reported, the count is only a lower bound, so no wall is called disconnected:
 * `partialCounts` says so once instead. The Facility filter and the attention list share this rule.
 * Once every missing screen is reported to the facility team it stays listed, for review only:
 * someone is already on it (OPS-28).
 */
export function wallAttention(wall: WallScreens): AttentionItem | null {
    const { total, connected, complete } = wall.screens;
    if (!complete || !total || connected >= total) return null;
    const name = wall.name || wall.wallId;
    const missing = total - connected;
    const reported = Math.min(wall.reported ?? 0, missing);
    return {
        id: 'wall:' + wall.wallId,
        level:
            reported === missing
                ? 'info'
                : connected === 0 && wall.boundProjectId
                  ? 'error'
                  : 'warn',
        title:
            connected === 0
                ? `${name}: no screens connected`
                : `${name}: ${missing} ${missing === 1 ? 'screen' : 'screens'} not connected`,
        body: `${connected} of ${total} ${total === 1 ? 'screen' : 'screens'} connected.${wall.boundProjectId ? ' The display is showing something right now, so the room can see the gap.' : ''}${reported ? ` ${reported === missing ? (missing === 1 ? 'The missing screen is' : `The ${missing} missing screens are`) : `${reported} of the ${missing} missing screens ${reported === 1 ? 'is' : 'are'}`} reported to the facility team.` : ''}`,
        to: { to: '/admin/walls/$wallId', params: { wallId: wall.wallId } },
        action: 'Investigate'
    };
}

/** One item while some gateway has not reported, instead of a guess for every wall. */
export function partialCounts(walls: readonly WallScreens[]): AttentionItem | null {
    if (walls.every((wall) => wall.screens.complete)) return null;
    return {
        id: 'walls:partial',
        level: 'warn',
        title: 'Screen counts are incomplete',
        body: 'A server has not reported its screens yet, so displays may have more connected than shown.',
        to: { to: '/admin/capacity' },
        action: 'Investigate'
    };
}

/**
 * A live binding kept only because a gateway's presence stayed unknown past the vacancy retries:
 * nobody may be using the wall. An operator checks it and releases it from the wall's page.
 */
export function heldAttention(wall: WallScreens): AttentionItem | null {
    if (!wall.presenceUnknownSince) return null;
    const name = wall.name || wall.wallId;
    return {
        id: 'wall-held:' + wall.wallId,
        level: 'warn',
        title: `${name} may be kept for someone who has left`,
        body: 'Its editors may have left, but a server stopped reporting, so Vizzy kept the display for them. If no one is using it, clear what it shows.',
        to: { to: '/admin/walls/$wallId', params: { wallId: wall.wallId } },
        action: 'Investigate'
    };
}

/**
 * The issue sentence of a display's row in Facility (OPS-17): screens not connected, how many are
 * reported to the facility team, and a display kept for someone who may have left. Null when the
 * display needs nothing. While a server has not reported, no screen is called missing.
 */
export function wallIssue(wall: WallScreens) {
    const { total, connected, complete } = wall.screens;
    const missing = complete && total > connected ? total - connected : 0;
    const reported = Math.min(wall.reported ?? 0, missing);
    const parts = [];
    if (missing)
        parts.push(
            `${missing} ${missing === 1 ? 'screen' : 'screens'} not connected${reported ? `, ${reported === missing ? (missing === 1 ? 'reported' : 'all reported') : `${reported} reported`} to the facility team` : ''}.`
        );
    if (wall.presenceUnknownSince)
        parts.push(
            'Kept for someone who may have left. Clear what it shows if no one is using it.'
        );
    return parts.length ? parts.join(' ') : null;
}
