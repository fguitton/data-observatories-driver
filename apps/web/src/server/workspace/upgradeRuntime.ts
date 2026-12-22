import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { projectLibraryCollections, workspaceCollections } from '@repo/db/project-library';
import type { Db } from 'mongodb';

import { createObjectStore } from '../../lib/assetStorage';
import { localLegacyMedia } from '../../lib/jobs/legacyMedia';
import type { WorkspaceDocuments } from '../collections';
import { importLegacyAssets } from '../importLegacyAssets';
import { checkLocalLibrary } from '../localLibrary';
import { checkStorageIdentity } from '../storageIntegrity';
import { pyramidPlan, maintainPyramid } from '../tileRetention';
import { verifySourceHistory } from './git';
import { releaseObjects } from './releaseObjects';
import type { Release } from './runs';
import { repository, validateTree } from './store';

export function upgradeRuntime(settings: Record<string, string | undefined>) {
    const store = createObjectStore(settings);
    const root = settings.APP_DATA_DIR ?? join(process.cwd(), '.data');
    const assets = settings.ASSET_DIR || join(root, 'assets');
    return {
        checkLocalLibrary: store
            ? undefined
            : (db: Db, pin: boolean, apply = false) => checkLocalLibrary(db, assets, pin, apply),
        checkLocalTiles: store
            ? undefined
            : async (db: Db) => {
                  for await (const row of projectLibraryCollections(db).assets.find(
                      { 'deepZoom.status': 'ready' },
                      { projection: { deepZoom: 1, deepZoomJobId: 1 } }
                  )) {
                      try {
                          const plan = pyramidPlan(
                              String(row._id),
                              row.deepZoomJobId,
                              row.deepZoom,
                              row.deepZoom,
                              null,
                              root
                          )!;
                          await maintainPyramid(plan, null, 'inspect');
                      } catch (cause) {
                          throw Error(
                              'Missing or invalid Deep Zoom archive for ' +
                                  String(row._id) +
                                  '. Mount the original image-tiles directory on the gateway.',
                              { cause }
                          );
                      }
                  }
              },
        checkIdentity: store
            ? (db: Db, mode: 'preflight' | 'prepare' | 'activate' | 'verify') =>
                  checkStorageIdentity(db, store, mode)
            : undefined,
        checkStorage: store ? (adopt: boolean) => store.checkAccess(adopt) : undefined,
        importMedia: store
            ? (db: Db, apply: boolean, check: () => Promise<void>) =>
                  importLegacyAssets(
                      db,
                      store,
                      assets,
                      root,
                      apply,
                      check,
                      settings.TMP_DIR || join(root, 'tmp')
                  )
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
            const sizes = new Map<string, number>();
            const blobIds = new Map<string, string>();
            for (const ref of refs) {
                if (
                    !Number.isSafeInteger(ref.version) ||
                    ref.version < 1 ||
                    typeof ref.dirty !== 'boolean' ||
                    !Array.isArray(ref.files) ||
                    typeof ref.commit !== 'string' ||
                    typeof ref.pack !== 'string' ||
                    !!ref.commit !== !!ref.pack
                )
                    throw Error('Invalid workspace head');
                validateTree(ref.files);
                // The working tree can contain changes that are not in any Git pack.
                for (let i = 0; i < ref.files.length; i += 8) {
                    await Promise.all(
                        ref.files.slice(i, i + 8).map(async (file) => {
                            if (!/^[a-f0-9]{64}$/.test(file.hash))
                                throw Error('Invalid workspace object');
                            let size = sizes.get(file.hash);
                            if (size === undefined) {
                                const bytes = await repo.read(file.hash);
                                size = bytes.length;
                                blobIds.set(
                                    file.hash,
                                    createHash('sha1')
                                        .update('blob ' + size + '\0')
                                        .update(bytes)
                                        .digest('hex')
                                );
                            }
                            if (file.size !== size) throw Error('Workspace file size mismatch');
                            sizes.set(file.hash, size);
                        })
                    );
                }
            }
            for (const pin of pins) {
                if (!/^[a-f0-9]{64}$/.test(pin.artifact)) throw Error('Invalid artifact');
                const bundle = JSON.parse((await repo.read(pin.artifact)).toString());
                if (
                    !Array.isArray(bundle?.programs) ||
                    bundle.commit !== pin.source ||
                    bundle.configVersion !== pin.configVersion
                )
                    throw Error('Release metadata mismatch');
                for (const hash of releaseObjects(bundle))
                    if (!sizes.has(hash)) sizes.set(hash, (await repo.read(hash)).length);
            }
            await verifySourceHistory(repo, refs, sources, pins, blobIds);
        }
    };
}
