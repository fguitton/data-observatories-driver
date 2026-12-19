/** A version as the history graph needs it: its parents and whether it is a saved version. */
export type GraphNode = {
    id: string;
    parentId: string | null;
    mergeParentId?: string | null;
    isMutableHead: boolean;
    isAutoSave: boolean;
};

/**
 * Where a branch stands against main in one format (VER-18): the version they share (`base`),
 * and how many saved versions each has that the other does not. `known` is false when the
 * branch's history reaches a working copy instead of a saved version: it started before Studio
 * recorded which version a branch starts from, so its base cannot be found.
 */
export type Divergence = { known: boolean; base: string | null; ahead: number; behind: number };

/** The saved version a working copy was last saved as, or started from. */
export function tipOf(head: GraphNode | undefined) {
    return head?.parentId ?? null;
}

function ancestry(byId: Map<string, GraphNode>, tip: string | null) {
    const seen: string[] = [];
    const visited = new Set<string>();
    const queue = tip ? [tip] : [];
    let known = true;
    while (queue.length) {
        const id = queue.shift()!;
        if (visited.has(id)) continue;
        visited.add(id);
        const node = byId.get(id);
        if (!node || node.isMutableHead || node.isAutoSave) {
            known = false;
            continue;
        }
        seen.push(id);
        for (const parent of [node.parentId, node.mergeParentId]) if (parent) queue.push(parent);
    }
    return { order: seen, set: new Set(seen), known };
}

/** Compares a branch's latest version with main's on the version graph (`parentId` and merges). */
export function divergence(
    nodes: GraphNode[],
    mainTip: string | null,
    branchTip: string | null
): Divergence {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const main = ancestry(byId, mainTip),
        branch = ancestry(byId, branchTip);
    const base = main.order.find((id) => branch.set.has(id)) ?? null;
    return {
        known: branch.known || base !== null,
        base,
        ahead: branch.order.filter((id) => !main.set.has(id)).length,
        behind: main.order.filter((id) => !branch.set.has(id)).length
    };
}
