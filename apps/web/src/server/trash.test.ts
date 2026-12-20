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
import { emptyTrash, projectTrash, restoreFromTrash, trashList } from './trash';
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
            await rows.projects.insertOne({
                _id: projectId,
                name: 'Argo floats',
                collaborators: [
                    { email: 'owner@example.test', role: 'owner' },
                    { email: 'editor@example.test', role: 'editor' },
                    { email: 'viewer@example.test', role: 'viewer' }
                ]
            });
            const editor = { email: 'editor@example.test', role: 'user' };
            const viewer = { email: 'viewer@example.test', role: 'user' };
            const stranger = { email: 'stranger@example.test', role: 'user' };
            const operator = { email: 'operator@example.test', role: 'operator' };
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
            await rows.assets.insertOne({ projectId, name: 'live.png', url: 'live.png' });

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
                shared: false,
                deletedBy: 'editor@example.test'
            });
            // Another project's removed file is not in this project's Trash.
            await rows.assets.insertOne({
                projectId: new ObjectId(),
                name: 'elsewhere.png',
                url: 'elsewhere.png',
                deletedAt: 5000
            });
            expect((await trashList(db)).count).toBe(4);
            const own = await projectTrash(db, editor, project);
            expect(own.count).toBe(3);
            expect(own.items.map((item) => item.name)).toEqual(listed.items.map((i) => i.name));
            expect(
                (await projectTrash(db, { ...editor, email: 'owner@example.test' }, project)).count
            ).toBe(3);
            // Viewers, people outside the project and operators get no project Trash.
            for (const person of [viewer, stranger, operator])
                expect(await failure(projectTrash(db, person, project))).toContain(
                    'owners and editors'
                );
            // Viewers and outsiders cannot restore either; nothing changes.
            for (const person of [viewer, stranger])
                expect(await failure(restoreFromTrash(db, unused.id, person))).toContain(
                    'owners and editors'
                );
            expect((await projectTrash(db, editor, project)).count).toBe(3);
            await rows.assets.deleteOne({ name: 'elsewhere.png' });

            // Undo puts it back in Media, recorded in Activity.
            await restoreFromTrash(db, unused.id, editor);
            expect((await rows.assets.findOne({ _id: new ObjectId(unused.id) }))?.deletedAt).toBe(
                undefined
            );
            expect((await projectTrash(db, editor, project)).count).toBe(2);
            expect(await audits.findOne({ action: 'ASSET_RESTORED' })).toMatchObject({
                actorId: 'editor@example.test',
                projectId,
                resourceId: unused.id
            });
            expect(await failure(restoreFromTrash(db, unused.id, editor))).toContain(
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

            // Operators restore any project's file from Operations.
            await restoreFromTrash(db, released.id, operator);
            expect(
                (await rows.assets.findOne({ _id: new ObjectId(released.id) }))?.deletedAt
            ).toBeUndefined();

            // Removed shared media is in Trash too, but in no project's Trash, and only operators
            // and administrators restore it (decision 115).
            const shared = new ObjectId();
            await rows.assets.insertOne({
                _id: shared,
                projectId,
                name: 'shared.png',
                url: 'shared.png',
                public: true,
                deletedAt: 9000,
                deletedBy: 'operator@example.test'
            });
            expect((await trashList(db)).items[0]).toMatchObject({
                name: 'shared.png',
                shared: true
            });
            expect(
                (await projectTrash(db, editor, project)).items.map((item) => item.name)
            ).not.toContain('shared.png');
            expect(await failure(restoreFromTrash(db, String(shared), editor))).toContain(
                'operator or administrator'
            );
            expect((await rows.assets.findOne({ _id: shared }))?.deletedAt).toBe(9000);
            await restoreFromTrash(db, String(shared), operator);
            expect((await rows.assets.findOne({ _id: shared }))?.deletedAt).toBeUndefined();

            // A file whose deletion has started cannot come back half deleted.
            await rows.receipts.insertOne({ _id: failed, status: 'pending' });
            expect(await failure(restoreFromTrash(db, String(failed), editor))).toContain(
                'already being deleted'
            );
        } finally {
            await db.dropDatabase();
            await client.close();
            await rm(directory, { recursive: true, force: true });
        }
    }
);
