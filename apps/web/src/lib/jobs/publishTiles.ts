import { DatabaseSync } from 'node:sqlite';

import { tileKey, type ObjectStore } from '../assetStorage';

// Convert the worker's closed MBTiles archive to individually addressable XYZ
// objects. Keep only a small batch of compressed WebPs in memory at a time.
export async function publishTiles(
    store: ObjectStore,
    archive: string,
    sourceId: string,
    signal: AbortSignal,
    write: (key: string, tile: Blob) => Promise<void> = (key, tile) => store.put(key, tile, signal),
    levels?: { columns: number; rows: number }[]
) {
    const db = new DatabaseSync(archive, { readOnly: true });
    let count = 0;
    try {
        if (levels) {
            const meta = db.prepare("SELECT value FROM metadata WHERE name='name'").get();
            if (meta?.value !== sourceId) throw Error('Wrong tile archive');
            const coverage = db.prepare(
                'SELECT count(*) AS n FROM (SELECT DISTINCT tile_column,tile_row FROM tiles WHERE zoom_level=? AND tile_column>=0 AND tile_column<? AND tile_row>=? AND tile_row<? AND length(tile_data) BETWEEN 12 AND 2097152)'
            );
            for (const [z, level] of levels.entries()) {
                if (
                    coverage.get(z, level.columns, 2 ** z - level.rows, 2 ** z)?.n !==
                    level.columns * level.rows
                )
                    throw Error('Incomplete Deep Zoom archive ' + sourceId);
            }
        }
        const rows = db.prepare(
            'SELECT zoom_level AS z,tile_column AS x,tile_row AS r,CASE WHEN length(tile_data)<=2097152 THEN tile_data END AS data FROM tiles'
        );
        const batch: Array<() => Promise<void>> = [];
        async function flush() {
            const results = await Promise.allSettled(
                batch.splice(0).map((writeTile) => writeTile())
            );
            for (const result of results) if (result.status === 'rejected') throw result.reason;
        }
        for (const row of rows.iterate()) {
            signal.throwIfAborted();
            const z = Number(row.z),
                x = Number(row.x),
                y = 2 ** z - 1 - Number(row.r);
            const bytes = row.data;
            if (
                !(bytes instanceof Uint8Array) ||
                bytes.length > 2 * 1024 * 1024 ||
                bytes.length < 12
            )
                throw Error('Invalid tile data');
            const key = tileKey({ sourceId, z, x, y });
            if (
                ![z, x, y].every((n) => Number.isSafeInteger(n) && n >= 0) ||
                z > 30 ||
                x >= 2 ** z ||
                y >= 2 ** z ||
                (levels && (!levels[z] || x >= levels[z]!.columns || y >= levels[z]!.rows)) ||
                Buffer.from(bytes.subarray(8, 12)).toString() !== 'WEBP'
            )
                throw Error('Invalid WebP tile in archive');
            const tile = new Blob([Uint8Array.from(bytes)], { type: 'image/webp' });
            batch.push(() => write(key, tile));
            count++;
            if (batch.length === 8) await flush();
        }
        await flush();
        if (!count) throw Error('Empty tile archive');
        return count;
    } finally {
        db.close();
    }
}
