import { deepEqual, equal, match, throws } from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseChangedLines, parseLcov } from './coverage.mjs';

const coverageScript = fileURLToPath(new URL('./coverage.mjs', import.meta.url));

function record(path, ...hits) {
    return [
        `SF:${path}`,
        ...hits.map((count, index) => `DA:${index + 1},${count}`),
        'end_of_record',
        ''
    ].join('\n');
}

test('parses Bun line coverage with absolute paths, duplicate records and CRLF', () => {
    const root = process.cwd();
    const path = 'apps/web/src/server/workspace/runtime.ts';
    const report = [
        record(join(root, path), 0, 2),
        record(path, 3, 0, 1),
        record('apps/web/src/server/workspace/runtime.test.ts', 1),
        record('apps/web/src/routeTree.gen.ts', 1),
        record('node_modules/external/src/index.ts', 1),
        record('packages/db/src/clusterTypes.d.ts', 1)
    ]
        .join('')
        .replaceAll('\n', '\r\n');

    deepEqual(
        parseLcov(report, root),
        new Map([
            [
                path,
                new Map([
                    [1, 3],
                    [2, 2],
                    [3, 1]
                ])
            ]
        ])
    );
    throws(() => parseLcov(record('node_modules/external/src/index.ts', 1)), /no measured/);
});

test('uses destination hunk ranges and ignores deleted, binary and non-source lines', () => {
    const patch = [
        'diff --git a/apps/web/src/old.ts b/apps/web/src/new name.ts',
        'rename from apps/web/src/old.ts',
        'rename to apps/web/src/new name.ts',
        '--- a/apps/web/src/old.ts',
        '+++ b/apps/web/src/new name.ts\t',
        '@@ -3,2 +3 @@',
        '-remove',
        '-remove',
        '+++ b/apps/web/src/fake.ts',
        '@@ -10 +9,2 @@',
        '-before',
        '+after',
        '+added',
        '@@ -14 +13,0 @@',
        '-deleted',
        'diff --git a/apps/web/src/unit.test.ts b/apps/web/src/unit.test.ts',
        '+++ b/apps/web/src/unit.test.ts',
        '@@ -0,0 +1 @@',
        '+test',
        'diff --git a/apps/web/src/deleted.ts b/apps/web/src/deleted.ts',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-delete',
        'diff --git a/apps/web/src/binary.ts b/apps/web/src/binary.ts',
        'Binary files differ'
    ].join('\n');

    deepEqual(
        parseChangedLines(patch),
        new Map([
            [
                'apps/web/src/new name.ts',
                [
                    [3, 4],
                    [9, 11]
                ]
            ]
        ])
    );
});

test('reports real PR Git changes, saves a baseline and gates lost coverage in unchanged files', (context) => {
    const cwd = mkdtempSync(join(tmpdir(), 'studio-coverage-test-'));
    context.after(() => rmSync(cwd, { recursive: true, force: true }));
    const workspace = 'apps/web/src/server/workspace/releaseObjects.ts';
    const storage = 'apps/web/src/server/libraryStorage.ts';
    const cluster = 'apps/web/src/server/cluster/presence.ts';
    const unmeasured = 'apps/web/src/server/cluster/unmeasured.ts';
    const lcov = join(cwd, 'lcov.info');
    const snapshot = join(cwd, 'baseline.json');
    const event = join(cwd, 'event.json');
    const summary = join(cwd, 'summary.md');
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const report = (env) =>
        spawnSync(process.execPath, [coverageScript], {
            cwd,
            encoding: 'utf8',
            env: {
                ...process.env,
                GITHUB_EVENT_NAME: '',
                GITHUB_STEP_SUMMARY: '',
                COVERAGE_BASE_REF: undefined,
                COVERAGE_BASELINE: '',
                COVERAGE_SNAPSHOT: '',
                COVERAGE_LCOV: lcov,
                ...env
            }
        });

    git('init', '-q');
    git('config', 'user.name', 'CI Test');
    git('config', 'user.email', 'ci@example.test');
    git('config', 'core.autocrlf', 'false');
    git('config', 'core.hooksPath', '.git/no-hooks');
    mkdirSync(join(cwd, 'apps/web/src/server/workspace'), { recursive: true });
    mkdirSync(join(cwd, 'apps/web/src/server/cluster'));
    for (const path of [workspace, storage, cluster]) writeFileSync(join(cwd, path), 'a\nb\n');
    git('add', '.');
    git('commit', '-qm', 'Base');
    const base = git('rev-parse', 'HEAD');
    writeFileSync(lcov, record(workspace, 1, 1) + record(storage, 1, 0) + record(cluster, 1, 1));

    const first = report({ COVERAGE_BASELINE: snapshot, COVERAGE_SNAPSHOT: snapshot });
    equal(first.status, 0, first.stderr);
    match(first.stdout, /No usable main baseline/);
    equal(JSON.parse(readFileSync(snapshot, 'utf8')).commit, base);

    writeFileSync(join(cwd, workspace), 'a\nchanged\nadded\n');
    writeFileSync(join(cwd, unmeasured), 'a\n');
    git('add', workspace, unmeasured);
    git('commit', '-qm', 'PR');
    writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base } } }));
    const pr = {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: event,
        GITHUB_STEP_SUMMARY: summary,
        COVERAGE_BASELINE: snapshot
    };

    writeFileSync(lcov, record(workspace, 1, 0, 1) + record(storage, 1, 0) + record(cluster, 1, 1));
    const pass = report(pr);
    equal(pass.status, 0, pass.stderr);
    match(pass.stdout, /Workspace \| 2\/3 \(66\.7%\) \| 1\/2 \(50\.0%\) \| 2\/2/);
    match(pass.stdout, /Publishing \| 2\/3/);
    match(pass.stdout, /Storage \| 1\/2/);
    match(pass.stdout, /Cluster \| 2\/2/);
    match(pass.stdout, /did not report coverage for 1 of 2 changed source files/);
    match(pass.stdout, /unmeasured\.ts/);
    match(readFileSync(summary, 'utf8'), /No coverage lost in unchanged files/);

    writeFileSync(lcov, record(workspace, 1, 0, 1) + record(storage, 0, 1));
    const regression = report(pr);
    equal(regression.status, 1, regression.stderr);
    match(regression.stdout, /Coverage regression in 2 unchanged files/);
    match(regression.stdout, /libraryStorage\.ts<\/code> lines 1/);
    match(regression.stdout, /presence\.ts<\/code> lines 1, 2/);

    const main = git('rev-parse', 'HEAD');
    git('checkout', '-q', '--detach', base);
    writeFileSync(snapshot, JSON.stringify({ commit: main, lcov: record(cluster, 1, 1) }));
    const newerBaseline = report({ COVERAGE_BASELINE: snapshot });
    equal(newerBaseline.status, 0, newerBaseline.stderr);
    match(newerBaseline.stdout, /No usable main baseline/);
});
