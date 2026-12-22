import { layerName } from './layerNames';
import type { LayerWithEditorState } from './types';

/** Text folded for matching: lower case, accents and other combining marks removed. */
export function foldText(text: string): string {
    return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

const ENTITIES: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    '#39': "'",
    apos: "'",
    nbsp: ' '
};

/** A Text layer's words: each tag separates words, entities decoded. */
export function textLayerWords(html: string): string {
    return html
        .replace(/<[^>]*>/g, ' ')
        .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, name: string) => ENTITIES[name])
        .replace(/\s+/g, ' ')
        .trim();
}

/** The library key of a media address: `/api/assets/<key>` and `<key>` name the same file. */
export function assetKey(url: string): string {
    return (url.split(/[?#]/)[0] ?? '').replace(/^\/api\/assets\//, '');
}

/** Image text recognised in the library, by asset key. */
export type LayerImageText = ReadonlyMap<string, string>;

export type LayerMatchSource = 'name' | 'text' | 'image';

export interface LayerMatch {
    layer: LayerWithEditorState;
    /** Where the query was found: the name wins, then the layer's own text, then image text. */
    source: LayerMatchSource;
    /** A short piece of the matched text, for matches outside the name. */
    excerpt?: string;
}

function mediaText(layer: LayerWithEditorState, imageText: LayerImageText): string {
    if (layer.type !== 'image' && layer.type !== 'video') return '';
    return imageText.get(assetKey(layer.url)) ?? '';
}

/** Around 60 characters of `text` centred on the match, cut at word edges where possible. */
function excerptOf(text: string, start: number, length: number): string {
    const from = Math.max(0, start - 24);
    const to = Math.min(text.length, start + length + 36);
    let piece = text.slice(from, to).replace(/\s+/g, ' ').trim();
    if (from > 0) piece = '…' + piece.replace(/^\S*\s/, '');
    if (to < text.length) piece = piece.replace(/\s\S*$/, '') + '…';
    return piece;
}

/** Where `query` (already folded) sits in `text`, or -1. Folding keeps NFKD offsets close enough. */
function find(text: string, query: string): number {
    return foldText(text).indexOf(query);
}

/**
 * The layers of `stack` (front first) that match `query`, in the same order. A blank query
 * matches every layer. Matching ignores case and accents, and looks at the layer's name, the
 * words of a Text layer, and the recognised text of an image or video's library asset.
 */
export function filterLayers(
    stack: readonly LayerWithEditorState[],
    query: string,
    imageText: LayerImageText = new Map()
): LayerMatch[] {
    const folded = foldText(query.trim());
    if (!folded) return stack.map((layer) => ({ layer, source: 'name' }));
    const matches: LayerMatch[] = [];
    for (const layer of stack) {
        if (find(layerName(layer), folded) >= 0) {
            matches.push({ layer, source: 'name' });
            continue;
        }
        const words = layer.type === 'text' ? textLayerWords(layer.textHtml) : '';
        const inWords = find(words, folded);
        if (inWords >= 0) {
            matches.push({
                layer,
                source: 'text',
                excerpt: excerptOf(words, inWords, folded.length)
            });
            continue;
        }
        const recognised = mediaText(layer, imageText);
        const inImage = find(recognised, folded);
        if (inImage >= 0)
            matches.push({
                layer,
                source: 'image',
                excerpt: excerptOf(recognised, inImage, folded.length)
            });
    }
    return matches;
}

/** The library keys of a stack's images and videos, for looking up their recognised text. */
export function mediaKeys(stack: Iterable<LayerWithEditorState>): string[] {
    const keys = new Set<string>();
    for (const layer of stack)
        if ((layer.type === 'image' || layer.type === 'video') && layer.url && !layer.isUploading) {
            const key = assetKey(layer.url);
            if (key && !/^(?:data|blob):/i.test(key)) keys.add(key);
        }
    return [...keys].sort();
}

/** A drop in the list: these rows go just before or just after the row they were dropped on. */
export interface ListMove {
    ids: readonly string[];
    overId: string;
    placement: 'before' | 'after';
}

/**
 * Applies a drop made in a filtered list to the whole list. The moved rows keep their own order
 * and land beside the row they were dropped on; every row the filter hides keeps its place
 * relative to the others. Returns null when the drop names a row that is not in `order`.
 */
export function applyListMove(order: readonly string[], move: ListMove): string[] | null {
    const moving = new Set(move.ids);
    if (moving.has(move.overId) || !order.includes(move.overId)) return null;
    if (![...moving].every((id) => order.includes(id))) return null;
    const moved = order.filter((id) => moving.has(id));
    const rest = order.filter((id) => !moving.has(id));
    const at = rest.indexOf(move.overId) + (move.placement === 'after' ? 1 : 0);
    return [...rest.slice(0, at), ...moved, ...rest.slice(at)];
}
