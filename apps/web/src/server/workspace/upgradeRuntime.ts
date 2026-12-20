import { join } from 'node:path';

import { workspaceCollections } from '@repo/db/project-library';
import type { Db } from 'mongodb';

import { createObjectStore } from '../../lib/assetStorage';
import { localLegacyMedia } from '../../lib/jobs/legacyMedia';
import type { WorkspaceDocuments } from '../collections';
import { importLegacyAssets } from '../importLegacyAssets';
import { verifySourceHistory } from './git';
import type { Release } from './runs';
import { repository } from './store';

export function upgradeRuntime(settings: Record<string, string | undefined>) {
    const store = createObjectStore(settings);
    const root = settings.APP_DATA_DIR ?? join(process.cwd(), '.data');
    const assets = settings.ASSET_DIR || join(root, 'assets');
    return {
        importMedia: store
            ? (db: Db, apply: boolean, check: () => Promise<void>) =>
                  importLegacyAssets(db, store, assets, root, apply, check)
            : undefined,
        legacyMedia: store
            ? undefined
            : localLegacyMedia(assets, settings.TMP_DIR || join(root, 'tmp')),
        settings,
        key: settings.SERVER_CONFIG_ENCRYPTION_KEY,
        namespace: (values: Record<string, string | undefined>) =>
            createObjectStore(values)?.namespace,
        async verifyWorkspace(
            db: Db,
            project: string,
            sources: string[],
            pins: Pick<Release, 'source' | 'artifact' | 'pack' | 'configVersion'>[]
        ) {
            const { heads, objects } = workspaceCollections<WorkspaceDocuments>(db);
            const repo = repository({ client: db.client, heads, objects }, store, project);
            const refs = await heads.find({ _id: { $regex: '^' + project + '(:|$)' } }).toArray();
            for (const pin of pins) {
                if (!/^[a-f0-9]{64}$/.test(pin.artifact)) throw Error('Invalid artifact');
                const bundle = JSON.parse((await repo.read(pin.artifact)).toString());
                if (
                    !Array.isArray(bundle?.programs) ||
                    bundle.commit !== pin.source ||
                    bundle.configVersion !== pin.configVersion
                )
                    throw Error('Release metadata mismatch');
            }
            await verifySourceHistory(repo, refs, sources, pins);
        }
    };
}
