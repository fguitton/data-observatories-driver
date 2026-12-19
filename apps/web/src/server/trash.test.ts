import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    operationsCollections,
    retentionCollections,
    workspaceCollections
} from '@repo/db/project-library';
import { MongoClient, ObjectId } from 'mongodb';

import { assetReader } from '../lib/assetStorage';
import type { WorkspaceDocuments } from './collections';
import { emptyTrash, restoreFromTrash, trashList, trashedProject } from './trash';
import { digest, repository } from './workspace/store';

const failure = (work: Promise<unknown>) =>
    work.then(
        () => '',
        (error: Error) => error.message
    );

const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');

test.skipIf(!uri)(
    'Trash keeps removed media restorable until emptied by hand, and never deletes what a release uses (PLT-62)',
    async () => {
        const client = new MongoClient(uri!);
        const db = client.db('trash_' + new ObjectId());
        const directory = await mkdtemp(join(tmpdir(), 'trash-'));
        const location = { directory, store: null };
        try {
            const rows = retentionCollections(db);
            const ws = workspaceCollections<WorkspaceDocuments>(db);
            const audits = operationsCollections(db).audits;
            const projectId = new ObjectId();
            const project = String(projectId);
            await rows.projects.insertOne({ _id: projectId, name: 'Argo floats' });
            const repo = repository(ws, null, project);

            // A finished, indexed upload, as Media stores it.
            async function upload(name: string, deletedAt: number) {
                const _id = new ObjectId();
                const id = String(_id);
                const url = randomUUID().replaceAll('-', '') + '.png';
                const bytes = Buffer.from('png bytes of ' + name);
                await writeFile(join(directory, url), bytes);
                const snapshot = {
                    id,
                    original: { file: url, info: { size: bytes.length }, hashes: [digest(bytes)] },
                    variants: []
                };
                const version = digest(JSON.stringify(snapshot));
                const index = await repo.put(Buffer.from(JSON.stringify({ ...snapshot, version })));
                await rows.assets.insertOne({
                    _id,
                    projectId,
                    name,
                    url,
                    size: bytes.length,
                    mediaIndex: { index, version },
                    deletedAt,
                    deletedBy: 'editor@example.test'
                });
                return { id, url, index, version };
            }
            const unused = await upload('unused.png', 3000);
            const released = await upload('released.png', 2000);
            const artifact = await repo.put(
                Buffer.from(JSON.stringify({ programs: [], media: { logo: { id: released.id } } }))
            );
            await ws.releases.insertOne({
                _id: released.id,
                project,
                artifact
            } as WorkspaceDocuments['releases']);
            // A failed upload was never indexed; it cannot be checked, so it is never deleted.
            const failed = new ObjectId();
            await rows.assets.insertOne({
                _id: failed,
                projectId,
                name: 'cut.png',
                url: randomUUID().replaceAll('-', '') + '.png',
                mediaFailure: { code: 'truncated', jobId: null, at: 1 },
                deletedAt: 1000
            });
            await rows.assets.insertMany([
                { projectId, name: 'live.png', url: 'live.png' },
                { projectId, name: 'shared.png', url: 'shared.png', public: true, deletedAt: 9 }
            ]);

            const listed = await trashList(db);
            expect(listed.count).toBe(3);
            expect(listed.items.map((item) => item.name)).toEqual([
                'unused.png',
                'released.png',
                'cut.png'
            ]);
            expect(listed.items[0]).toMatchObject({
                projectId: project,
                projectName: 'Argo floats',
                deletedBy: 'editor@example.test'
            });
            expect(await trashedProject(db, unused.id)).toBe(project);

            // Undo puts it back in Media, recorded in Activity.
            await restoreFromTrash(db, unused.id, 'editor@example.test');
            expect((await rows.assets.findOne({ _id: new ObjectId(unused.id) }))?.deletedAt).toBe(
                undefined
            );
            expect(await trashedProject(db, unused.id)).toBeNull();
            expect(await audits.findOne({ action: 'ASSET_RESTORED' })).toMatchObject({
                actorId: 'editor@example.test',
                projectId,
                resourceId: unused.id
            });
            expect(await failure(restoreFromTrash(db, unused.id, 'editor@example.test'))).toContain(
                'no longer in Trash'
            );
            await rows.assets.updateOne(
                { _id: new ObjectId(unused.id) },
                { $set: { deletedAt: 3000 } }
            );

            // The confirmed count must match what is in Trash now, or nothing is deleted.
            expect(await failure(emptyTrash(db, location, 2, 'operator@example.test'))).toContain(
                'Trash changed'
            );
            expect((await trashList(db)).count).toBe(3);

            expect(await emptyTrash(db, location, 3, 'operator@example.test')).toEqual({
                deleted: 1,
                inUse: 1,
                unchecked: 1
            });
            expect(await rows.assets.findOne({ _id: new ObjectId(unused.id) })).toBeNull();
            expect(await assetReader(directory, null).size(unused.url)).toBeNull();
            // What a release uses stays, with its file.
            expect(await assetReader(directory, null).size(released.url)).not.toBeNull();
            expect((await trashList(db)).items.map((item) => item.name)).toEqual([
                'released.png',
                'cut.png'
            ]);
            expect(await audits.findOne({ action: 'TRASH_EMPTIED' })).toMatchObject({
                actorId: 'operator@example.test',
                changes: { deleted: 1, inUse: 1, unchecked: 1, confirmed: 3 }
            });
            expect(await audits.countDocuments({ action: 'ASSET_PURGED' })).toBe(1);

            // A file whose deletion has started cannot come back half deleted.
            await rows.receipts.insertOne({ _id: failed, status: 'pending' });
            expect(
                await failure(restoreFromTrash(db, String(failed), 'editor@example.test'))
            ).toContain('already being deleted');
        } finally {
            await db.dropDatabase();
            await client.close();
            await rm(directory, { recursive: true, force: true });
        }
    }
);
