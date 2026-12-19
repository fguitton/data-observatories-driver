import { expect, test } from 'bun:test';

import { workspaceCollections } from '@repo/db/project-library';
import { MongoClient, ObjectId } from 'mongodb';

import type { WorkspaceDocuments } from '../collections';
import { commitFiles, forkSource } from './git';
import { repository } from './store';

const uri = process.env.LIBRARY_TEST_MONGO;
// CI provides a replica set. A missing URI there must fail instead of skipping.
if (process.env.CI && !uri) throw Error('Set LIBRARY_TEST_MONGO to a disposable replica set');

test.skipIf(!uri)(
    'Fix this release makes a named experiment at the release’s code, not main’s latest (VER-59)',
    async () => {
        const client = new MongoClient(uri!);
        const db = client.db('fork_' + new ObjectId());
        try {
            const main = repository(
                workspaceCollections<WorkspaceDocuments>(db),
                null,
                String(new ObjectId())
            );
            const save = async (text: string) => {
                const head = await main.head();
                const file = await main.entry('src/a.ts', text);
                return commitFiles(main, { ...head, files: [file], dirty: true }, text);
            };
            const released = await save('released\n');
            await save('later\n');

            const fix = await forkSource(main, 'fix/release-1', {
                source: released.commit,
                pack: released.pack
            });
            expect(fix.refName).toBe('fix/release-1');
            expect(fix.commit).toBe(released.commit);
            const refs = await main.refs();
            expect(refs.map((r) => r.name).sort()).toEqual(['fix/release-1', 'main']);
            // The name is the one the person chose: a taken name is refused, never replaced.
            const again = await forkSource(main, 'fix/release-1', {
                source: released.commit,
                pack: released.pack
            }).then(
                () => '',
                (e: Error) => e.message
            );
            expect(again).toBe('Conflicting branch name');
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }
);
