import { MagnifyingGlassIcon, XIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { useEditorStore } from '~/lib/editorStore';
import { applyListMove, filterLayers, mediaKeys, type LayerMatch } from '~/lib/layerSearch';
import { layerImageTextQueryOptions } from '~/server/projects.queries';

import { DraggableList, LIST_ROW } from './DraggableList';
import { LayerItem } from './LayerItem';

/** The words a search found outside the layer's name. */
function matchDetail(match: LayerMatch): string | undefined {
    if (!match.excerpt) return undefined;
    return match.source === 'image' ? `In image: ${match.excerpt}` : match.excerpt;
}

/**
 * The Layers tab: front first, drag to reorder, double-click to bring a layer into view. The
 * search box narrows the rows to layers whose name, text or recognised image text matches; a
 * drag in the narrowed list moves the layer beside the row it is dropped on in the whole stack.
 */
export function LayerList() {
    const layers = useEditorStore((s) => s.layers);
    const projectId = useEditorStore((s) => s.projectId);
    const selectedLayerIds = useEditorStore((s) => s.selectedLayerIds);
    const reorderLayers = useEditorStore((s) => s.reorderLayers);
    const toggleLayerSelection = useEditorStore((s) => s.toggleLayerSelection);
    const setHoveredLayerId = useEditorStore((s) => s.setHoveredLayerId);
    const stageLayout = useEditorStore((s) => s.stageLayout);
    const [query, setQuery] = useState('');
    const search = useRef<HTMLInputElement>(null);
    const list = useRef<HTMLDivElement>(null);

    const sortedLayers = useMemo(
        () => Array.from(layers.values()).sort((a, b) => b.config.zIndex - a.config.zIndex),
        [layers]
    );
    const searching = query.trim().length > 0;
    const keys = useMemo(() => mediaKeys(sortedLayers), [sortedLayers]);
    const { data: imageText } = useQuery({
        ...layerImageTextQueryOptions(projectId ?? '', keys),
        enabled: searching && Boolean(projectId) && keys.length > 0
    });
    const matches = useMemo(
        () => filterLayers(sortedLayers, query, new Map(Object.entries(imageText ?? {}))),
        [sortedLayers, query, imageText]
    );
    const visibleIds = matches.map((m) => m.layer.numericId.toString());
    const visible = new Set(visibleIds);
    const details = new Map(matches.map((m) => [m.layer.numericId.toString(), matchDetail(m)]));
    const positions = new Map(sortedLayers.map((l, index) => [l.numericId.toString(), index + 1]));
    // A drag carries only the selected rows the list shows; hidden selected layers stay put.
    const shownSelection = searching
        ? selectedLayerIds.filter((id) => visible.has(id))
        : selectedLayerIds;
    const hiddenSelected = selectedLayerIds.length - shownSelection.length;

    const goToLayer = (layerId: string) => {
        const numericId = Number.parseInt(layerId, 10);
        if (!Number.isFinite(numericId)) return;
        const layer = layers.get(numericId);
        if (!layer) return;

        const slate = document.getElementById('slate');
        if (!(slate instanceof HTMLDivElement)) return;

        const logicalWidth = stageLayout.columns * stageLayout.screenWidth;
        const logicalHeight = stageLayout.rows * stageLayout.screenHeight;
        const scaleX = slate.scrollWidth / Math.max(1, logicalWidth);
        const scaleY = slate.scrollHeight / Math.max(1, logicalHeight);
        const targetLeft = layer.config.cx * scaleX - slate.clientWidth / 2;
        const targetTop = layer.config.cy * scaleY - slate.clientHeight / 2;
        const maxLeft = Math.max(0, slate.scrollWidth - slate.clientWidth);
        const maxTop = Math.max(0, slate.scrollHeight - slate.clientHeight);

        slate.scrollTo({
            left: Math.max(0, Math.min(maxLeft, targetLeft)),
            top: Math.max(0, Math.min(maxTop, targetTop)),
            behavior: 'smooth'
        });
    };

    const rows = () => Array.from(list.current?.querySelectorAll<HTMLElement>(LIST_ROW) ?? []);
    const clear = () => {
        setQuery('');
        search.current?.focus();
    };
    const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Escape' && query) {
            e.preventDefault();
            e.stopPropagation();
            setQuery('');
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            rows()[0]?.focus();
        } else if (e.key === 'Enter' && searching && visibleIds[0]) {
            e.preventDefault();
            toggleLayerSelection(visibleIds[0], false, false);
        }
    };
    // Up and Down step between rows, and Up from the first row returns to the search box.
    const onRowKey = (e: KeyboardEvent<HTMLDivElement>) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        const all = rows();
        const at = all.indexOf(e.currentTarget);
        if (at < 0) return;
        e.preventDefault();
        const next = at + (e.key === 'ArrowDown' ? 1 : -1);
        if (next < 0) search.current?.focus();
        else all[next]?.focus();
    };

    if (!sortedLayers.length)
        return (
            <p className="px-1 py-2 text-text-2">
                Nothing on this slide yet. Add text, a shape or media from the tool row.
            </p>
        );

    const total = sortedLayers.length;
    const count = matches.length;
    return (
        <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5 rounded-ctl border border-line bg-bg px-2 focus-within:ring-1 focus-within:ring-accent">
                <MagnifyingGlassIcon aria-hidden className="size-4 shrink-0 text-text-2" />
                <input
                    ref={search}
                    type="search"
                    aria-label="Search layers"
                    placeholder="Search layers"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={onSearchKey}
                    className="min-h-control min-w-0 flex-1 bg-transparent text-sm outline-none touch-only:min-h-touch [&::-webkit-search-cancel-button]:hidden"
                />
                {query && (
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        className="touch-only:size-touch"
                        aria-label="Clear search"
                        title="Clear search"
                        onClick={clear}
                    >
                        <XIcon />
                    </Button>
                )}
            </div>
            {searching && (
                <output className="block px-1 text-xs text-text-2" aria-live="polite">
                    {count
                        ? `${count} of ${total} ${total === 1 ? 'layer matches' : 'layers match'}`
                        : 'No layers match'}
                    {hiddenSelected > 0 &&
                        ` · ${hiddenSelected} selected ${hiddenSelected === 1 ? 'layer is' : 'layers are'} not shown`}
                </output>
            )}
            {count > 0 && (
                <div
                    ref={list}
                    className="flex flex-col gap-0.5"
                    aria-label={searching ? 'Matching layers, front first' : 'Layers, front first'}
                >
                    <DraggableList
                        items={matches.map(({ layer }) => ({
                            ...layer,
                            id: layer.numericId.toString()
                        }))}
                        selectedIds={shownSelection}
                        onReorder={(_, move) => {
                            const order = applyListMove(
                                sortedLayers.map((l) => l.numericId.toString()),
                                move
                            );
                            if (!order) return;
                            const stack = order.map((id) => {
                                const layer = layers.get(Number.parseInt(id, 10));
                                if (!layer) throw new Error('Could not find existing layer');
                                return layer;
                            });
                            reorderLayers(stack.reverse());
                        }}
                        onSelect={(id, shiftKey, ctrlKey) =>
                            toggleLayerSelection(id, shiftKey, ctrlKey, visibleIds)
                        }
                        onItemDoubleClick={(item) => goToLayer(item.id)}
                        onItemHover={(item) => setHoveredLayerId(item?.id ?? null)}
                        onItemKeyDown={(_, e) => onRowKey(e)}
                        isItemDisabled={(item) => Boolean(item.config.locked)}
                        itemRenderer={(layer, { isSelected }) => (
                            <LayerItem
                                layer={layer}
                                isSelected={isSelected}
                                detail={searching ? details.get(layer.id) : undefined}
                                position={
                                    searching
                                        ? { at: positions.get(layer.id) ?? 0, of: total }
                                        : undefined
                                }
                            />
                        )}
                        overlayRenderer={(layer) => (
                            <LayerItem
                                layer={layer}
                                isSelected={selectedLayerIds.includes(layer.id)}
                            />
                        )}
                        multiDragLabel={(n) => (
                            <div className="rounded-ctl border border-line bg-raised p-2 shadow-pop">
                                {n} {n === 1 ? 'layer' : 'layers'}
                            </div>
                        )}
                    />
                </div>
            )}
        </div>
    );
}
