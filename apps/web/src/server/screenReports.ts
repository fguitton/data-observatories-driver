import { operationsCollections } from '@repo/db/project-library';
import type { Db } from 'mongodb';

type Position = { c: number; r: number };
export type ScreenReport = {
    wallId: string;
    c: number;
    r: number;
    reference: string | null;
    by: { email: string; name: string | null };
    at: number;
};
const key = (wallId: string, { c, r }: Position) => `${wallId}:${c}:${r}`;

/**
 * Mark as reported (OPS-28): a person told the facility team about a screen that is not
 * connected. Vizzy sends nothing; it keeps who said so, when and their reference, replacing an
 * earlier report of the same screen.
 */
export async function reportScreen(
    db: Db,
    wallId: string,
    screen: Position,
    reference: string | null,
    by: { email: string; name: string | null },
    at = Date.now()
) {
    const report = { wallId, ...screen, reference: reference?.trim() || null, by, at };
    await operationsCollections(db).screenReports.replaceOne({ _id: key(wallId, screen) }, report, {
        upsert: true
    });
    return report;
}

/** The reports still open: every display's, or one display's. */
export function screenReports(db: Db, wallId?: string) {
    return operationsCollections(db)
        .screenReports.find<ScreenReport>(wallId === undefined ? {} : { wallId }, {
            projection: { _id: 0 }
        })
        .toArray();
}

/** A page connected at a reported position: the screen is back, so its report ends. */
export function screenRejoined(db: Db, wallId: string, screen: Position) {
    return operationsCollections(db).screenReports.deleteOne({ _id: key(wallId, screen) });
}
