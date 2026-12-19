/** The strip is at most this tall, as the prototype's strip above the editor's canvas (`.canvas .strip`). */
const MAX_STRIP_HEIGHT = 76;
/** …and never more than this share of the editor column, so Split keeps room for the stage. */
const MAX_STRIP_SHARE = 0.2;

/** Size of the whole-wall strip: the wall's aspect ratio, as wide as fits. */
export function stripSize(
    wall: { width: number; height: number },
    room: { width: number; height: number }
) {
    if (wall.width <= 0 || wall.height <= 0 || room.width <= 0) return { width: 0, height: 0 };
    const ratio = wall.width / wall.height;
    const height = Math.min(
        room.width / ratio,
        MAX_STRIP_HEIGHT,
        Math.max(16, room.height * MAX_STRIP_SHARE)
    );
    return { width: height * ratio, height };
}

/** The part of the wall the stage shows, in wall units, clamped to the wall. */
export function visibleSpan(
    wallWidth: number,
    stage: { scrollLeft: number; clientWidth: number; scale: number }
) {
    const scale = Math.max(stage.scale, 1e-6);
    const width = Math.min(wallWidth, stage.clientWidth / scale);
    const x = Math.max(0, Math.min(wallWidth - width, stage.scrollLeft / scale));
    return { x, width };
}

/**
 * What the stage shows, as the canvas label says it (prototype `localCanvas`): "Columns 1–5" and
 * "of 16 · all 4 rows", or "Whole display" and its screens when every column is in view.
 */
export function spanLabel(
    layout: { columns: number; rows: number; screenWidth: number },
    span: { x: number; width: number }
) {
    const columns = Math.max(1, Math.trunc(layout.columns));
    const rows = Math.max(1, Math.trunc(layout.rows));
    const screen = Math.max(layout.screenWidth, 1);
    const first = Math.min(columns, Math.floor(span.x / screen + 1e-3) + 1);
    const last = Math.max(
        first,
        Math.min(columns, Math.ceil((span.x + span.width) / screen - 1e-3))
    );
    if (first === 1 && last === columns)
        return { label: 'Whole display', sub: columns + ' × ' + rows + ' screens' };
    return {
        label: first === last ? 'Column ' + first : 'Columns ' + first + '–' + last,
        sub: 'of ' + columns + ' · ' + (rows === 1 ? 'one row' : 'all ' + rows + ' rows')
    };
}
