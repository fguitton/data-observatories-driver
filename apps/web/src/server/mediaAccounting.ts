import { retentionCollections } from '@repo/db/project-library';
import { ObjectId, type Db } from 'mongodb';

// Sizes in the catalogue count each upload once, even if many slides use it.
export async function recordedStorage(db: Db, scopeId: string | null) {
    const scope =
        scopeId === null
            ? { $or: [{ public: true }, { deletedAt: { $gt: 0 } }] }
            : scopeId === 'shared'
              ? { public: true }
              : { projectId: new ObjectId(scopeId), public: { $ne: true } };
    const totals = await retentionCollections(db)
        .assets.aggregate<{ _id: boolean; bytes: number; count: number; unknown: number }>([
            { $match: { ...scope, hidden: { $ne: true } } },
            {
                $group: {
                    _id: { $gt: ['$deletedAt', 0] },
                    count: { $sum: 1 },
                    bytes: { $sum: '$size' },
                    unknown: { $sum: { $cond: [{ $isNumber: '$size' }, 0, 1] } }
                }
            }
        ])
        .toArray();
    const total = (removed: boolean) => {
        const t = totals.find((r) => r._id === removed);
        return { bytes: t?.bytes ?? 0, count: t?.count ?? 0, unknown: t?.unknown ?? 0 };
    };
    return { available: total(false), trash: total(true) };
}
