import { workspaceCollections } from '@repo/db/project-library';
import type { Db } from 'mongodb';

import type { ObjectStore } from '../../lib/assetStorage';
import type { WorkspaceDocuments } from '../collections';
import { decodePackIndex, readPackParts } from './packIndex';
import { releaseObjects } from './releaseObjects';
import { repository } from './store';

const grace = 7 * 24 * 3600_000;

/**
 * No bucket listing and no age-only deletion. Only the installation coordinator
 * supplies renew, after verifying all version commits and draining writers.
 * A dry run never modifies either the receipts or the backing object store.
 */
export async function reclaimGitObjects(
    db: Db,
    store: ObjectStore | null,
    renew?: () => Promise<void>
) {
    const ws = workspaceCollections<WorkspaceDocuments>(db);
    const before = new Date(Date.now() - grace);
    const report = { objects: 0, bytes: 0, missing: 0 };
    const projects = await ws.gitReceipts.distinct('project', {
        schema: 1,
        written: { $lt: before }
    });
    for (const project of projects) {
        if (!/^[a-f0-9]{24}$/.test(project)) throw Error('Invalid Git allocation project');
        const repo = repository(ws, store, project);
        const live = new Set<string>(),
            seenPacks = new Set<string>();
        const keep = async (hash: string) => {
            if (seenPacks.has(hash)) return;
            seenPacks.add(hash);
            live.add(hash);
            for (const part of await readPackParts(repo, hash)) live.add(part);
        };
        // Never skip hidden branches. Segments may be shared by many manifests.
        const heads = await ws.heads.find({ _id: { $regex: '^' + project + '(:|$)' } }).toArray();
        if (!heads.length) continue;
        for (const head of heads) {
            if (head.pack) await keep(head.pack);
            for (const file of head.files) live.add(file.hash);
        }
        for await (const release of ws.releases.find({ project })) {
            if (release.pack) await keep(release.pack);
            live.add(release.artifact);
            const bundle = JSON.parse((await repo.read(release.artifact)).toString());
            for (const hash of releaseObjects(bundle)) live.add(hash);
        }
        for await (const receipt of ws.gitReceipts.find({
            project,
            schema: 1,
            written: { $lt: before }
        })) {
            const hash = receipt._id.slice(25);
            if (
                receipt._id !== project + ':' + hash ||
                !/^[a-f0-9]{64}$/.test(hash) ||
                !(receipt.written instanceof Date)
            )
                throw Error('Invalid Git receipt');
            if (live.has(hash)) continue;
            const key = 'workspaces/' + project + '/objects/' + hash;
            const exists = store
                ? (await store.size(key)) !== null
                : !!(await ws.objects.findOne({ _id: key }, { projection: { _id: 1 } }));
            if (exists) {
                const data = await repo.read(hash);
                const index = decodePackIndex(data);
                if (data.length !== receipt.bytes || receipt.kind !== (index ? 'index' : 'pack'))
                    throw Error('Git receipt mismatch');
                report.objects++;
                report.bytes += data.length;
            } else report.missing++;
            if (!renew) continue;
            await renew();
            const match = { _id: receipt._id, written: receipt.written, schema: 1 as const };
            if (!(await ws.gitReceipts.findOne(match)))
                throw Error('Git allocation changed during maintenance');
            if (exists) {
                if (store) await store.remove(key);
                else await ws.objects.deleteOne({ _id: key }, { writeConcern: { w: 'majority' } });
            }
            // A crash after deletion leaves a resumable receipt, never a lost object inventory.
            await ws.gitReceipts.deleteOne(match, { writeConcern: { w: 'majority' } });
        }
    }
    return report;
}
