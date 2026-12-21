import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { workspaceCollections } from '@repo/db/project-library';
import { MongoClient, ObjectId } from 'mongodb';

import type { ObjectStore } from '../../lib/assetStorage';
import type { WorkspaceDocuments } from '../collections';
import { commitFiles, prepareCommit, history } from './git';
import { reclaimGitObjects } from './gitRetention';
import { repository } from './store';

const uri = process.env.LIBRARY_TEST_MONGO ?? process.env.VIZZY_TEST_MONGO;
for (const remote of [false, true])
    test.skipIf(!uri)(
        'Git maintenance protects archived refs and pinned releases, resumes failed preparation, ' +
            (remote ? 'object store' : 'MongoDB'),
        async () => {
            const client = await MongoClient.connect(uri!);
            const db = client.db('retention_' + new ObjectId());
            try {
                const objects = new Map<string, Blob>();
                const store = remote
                    ? ({
                          put: async (key: string, data: Blob) => {
                              objects.set(key, data);
                          },
                          read: async (key: string) => {
                              const value = objects.get(key);
                              assert(value);
                              return value;
                          },
                          size: async (key: string) => objects.get(key)?.size ?? null,
                          remove: async (key: string) => {
                              objects.delete(key);
                          }
                      } as unknown as ObjectStore)
                    : null;
                const ws = workspaceCollections<WorkspaceDocuments>(db);
                const project = String(new ObjectId()),
                    repo = repository(ws, store, project);
                const edit = async (name: string) =>
                    repo.save(await repo.head(), {
                        dirty: true,
                        files: [await repo.entry('test.ts', name)]
                    });
                const push = async (name: string) => {
                    await commitFiles(repo, await edit(name), name);
                    return repo.head();
                };
                const pin = await push('published');
                await ws.releases.insertOne({
                    _id: String(new ObjectId()),
                    project,
                    source: pin.commit,
                    pack: pin.pack,
                    artifact: await repo.put(Buffer.from('{}')),
                    stage: 'wide',
                    approvedBy: 'editor',
                    created: new Date(),
                    tasks: [],
                    backend: false
                });
                const archived = await push('closed');
                await ws.heads.insertOne({
                    ...archived,
                    _id: project + ':' + 'b'.repeat(32),
                    gitHidden: true,
                    refName: 'old'
                });
                const old = await push('superseded');
                const failed = await prepareCommit(repo, await edit('never applied'), 'aborted');
                const current = await push('current');
                expect((await reclaimGitObjects(db, store)).objects).toBe(0);
                await ws.gitReceipts.updateMany({}, { $set: { written: new Date(0) } });
                const plan = await reclaimGitObjects(db, store);
                expect(plan.objects).toBeGreaterThanOrEqual(4);
                await assert.rejects(
                    reclaimGitObjects(db, store, async () => {
                        throw Error('Lease lost');
                    }),
                    /Lease lost/
                );
                expect(await reclaimGitObjects(db, store)).toEqual(plan);
                expect(await reclaimGitObjects(db, store, async () => {})).toEqual(plan);
                expect((await reclaimGitObjects(db, store)).objects).toBe(0);
                for (const ref of [old, failed]) await assert.rejects(repo.read(ref.pack));
                for (const [head, count] of [
                    [pin, 1],
                    [archived, 2],
                    [current, 4]
                ] as const)
                    expect(await history(repo, head)).toHaveLength(count);
                expect((await repo.source(current.files)).get('test.ts')).toBe('current');
            } finally {
                await db.dropDatabase();
                await client.close();
            }
        },
        60000
    );
