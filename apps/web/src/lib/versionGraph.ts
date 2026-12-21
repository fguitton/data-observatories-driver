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
    const seen = new Set<string>();
    const active = new Set<string>();
    const stack = tip ? [{ id: tip, exit: false }] : [];
    while (stack.length) {
        const { id, exit } = stack.pop()!;
        if (exit) {
            active.delete(id);
            continue;
        }
        const node = byId.get(id);
        if (!node || node.isMutableHead || node.isAutoSave || active.has(id))
            return { seen, known: false };
        if (seen.has(id)) continue;
        seen.add(id);
        active.add(id);
        stack.push({ id, exit: true });
        for (const parent of [node.parentId, node.mergeParentId])
            if (parent) stack.push({ id: parent, exit: false });
    }
    return { seen, known: true };
}

/** In a complete graph every parent of a common node is also common. Removing
 * those parents leaves just the best bases, independent of traversal order.
 * Incomparable bases need a review, never an arbitrary first match. */
export function divergence(
    nodes: GraphNode[],
    mainTip: string | null,
    branchTip: string | null
): Divergence {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const main = ancestry(byId, mainTip),
        branch = ancestry(byId, branchTip);
    const common = [...main.seen].filter((id) => branch.seen.has(id));
    const best = new Set(common);
    for (const id of common) {
        const node = byId.get(id)!;
        if (node.parentId) best.delete(node.parentId);
        if (node.mergeParentId) best.delete(node.mergeParentId);
    }
    const known = main.known && branch.known && (best.size === 1 || (!mainTip && !branchTip));
    return {
        known,
        base: known ? ([...best][0] ?? null) : null,
        ahead: branch.seen.size - common.length,
        behind: main.seen.size - common.length
    };
}
