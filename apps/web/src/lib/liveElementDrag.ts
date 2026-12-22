/**
 * Dragging a live element's file from the Side by side file list onto the stage. The drag carries
 * the project and the element's name; the stage adds a layer for it only when both match a live
 * element of the project it edits.
 */
const LIVE_ELEMENT_DRAG = 'application/x-vizzy-live-element';
const NAME = /^[^/]+$/;

type Transfer = Pick<DataTransfer, 'types' | 'getData' | 'setData' | 'effectAllowed'>;

/** Puts a live element of this project in a drag. */
export function startLiveElementDrag(data: Transfer, projectId: string, name: string) {
    data.effectAllowed = 'copy';
    data.setData(LIVE_ELEMENT_DRAG, JSON.stringify({ projectId, name }));
}

/** Whether a drag carries a live element (its data is unreadable until the drop). */
export function carriesLiveElement(data: Pick<DataTransfer, 'types'>) {
    return Array.from(data.types).includes(LIVE_ELEMENT_DRAG);
}

/** The layer address (`vizzy:element/Name`) a drop adds to this project, or null. */
export function droppedLiveElement(data: Pick<DataTransfer, 'getData'>, projectId: string) {
    const raw = data.getData(LIVE_ELEMENT_DRAG);
    if (!raw) return null;
    try {
        const drag = JSON.parse(raw) as { projectId?: unknown; name?: unknown };
        if (drag.projectId !== projectId || typeof drag.name !== 'string') return null;
        return NAME.test(drag.name) ? 'vizzy:element/' + drag.name : null;
    } catch {
        return null;
    }
}
