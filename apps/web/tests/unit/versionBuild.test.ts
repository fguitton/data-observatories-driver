import { describe, expect, test } from 'bun:test';

import type { MergeDeps } from '../../src/server/workspace/mergeIntoMain';
import { buildVersion } from '../../src/server/workspace/saveVersion';
import { WorkspaceError, type Head, type repository } from '../../src/server/workspace/store';

const code = { commit: 'c1', files: [] } as unknown as Head;
const repo = {} as ReturnType<typeof repository>;
const slides = [
    {
        slides: [
            {
                id: 's1',
                order: 0,
                name: 'Slide 1',
                layers: [],
                program: { kind: 'slide' as const, name: 'chart', parameters: {} }
            }
        ]
    }
];
const failing = (error: unknown) =>
    ({
        build: async () => {
            throw error;
        }
    }) as unknown as MergeDeps;

describe('a saved version’s build result shows people only what they can act on', () => {
    test('a build error written for the author keeps its text', async () => {
        const build = await buildVersion(
            failing(new WorkspaceError('chart.ts: Unexpected token', 422)),
            repo,
            code,
            slides
        );
        expect(build).toEqual({ status: 'failed', error: 'chart.ts: Unexpected token' });
    });
    test('any other failure becomes a plain message, and the log keeps the reason', async () => {
        const logged: unknown[] = [];
        const quiet = console.error;
        console.error = (...args: unknown[]) => void logged.push(...args);
        try {
            const internal = Object.assign(new Error('connection to mongo:27017 closed'), {
                code: 'ECONNRESET'
            });
            const build = await buildVersion(failing(internal), repo, code, slides);
            expect(build).toEqual({
                status: 'failed',
                error: 'Couldn’t build this version. Try again.'
            });
            expect(logged).toContain(internal);
        } finally {
            console.error = quiet;
        }
    });
    test('a build that can’t run now stays pending', async () => {
        const quiet = console.warn;
        console.warn = () => {};
        try {
            const build = await buildVersion(
                failing(new WorkspaceError('Git is busy.', 503)),
                repo,
                code,
                slides
            );
            expect(build).toEqual({ status: 'pending' });
        } finally {
            console.warn = quiet;
        }
    });
    test('a slide that names a missing program still says which', async () => {
        const deps = { build: async () => [] } as unknown as MergeDeps;
        const build = await buildVersion(deps, repo, code, slides);
        expect(build).toEqual({ status: 'failed', error: 'Slide 1 needs slide/chart' });
    });
});
