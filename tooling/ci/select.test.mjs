import { deepEqual, equal, match, throws } from 'node:assert/strict';
import { test } from 'node:test';

import { browserFileFilter } from './playwright.mjs';
import { classifyChanges, parseDiff, previousRun, select as selectForEvent } from './select.mjs';

const specs = [
    'editor-input-regressions.spec.ts',
    'editor-workflow.spec.ts',
    'media-upload.spec.ts',
    'multi-wall.visual.spec.ts',
    'sign-in-flow.spec.ts',
    'status-pages.spec.ts',
    'workspace-roles.spec.ts'
];
const select = (...paths) =>
    classifyChanges(
        paths.map((path) => ({ status: 'M', path })),
        specs
    );

test('draft documentation diffs and isolated unit changes skip the harnesses', () => {
    const docs = select('README.md', 'docs/testing/guide.md');
    equal(docs.mode, 'docs');
    equal(docs.integration, false);
    equal(docs.browser, false);
    equal(docs.workspace, false);
    const unit = select(
        'apps/web/src/lib/editorHistory.test.ts',
        'apps/web/tests/unit/roles.test.ts'
    );
    equal(unit.mode, 'incremental');
    equal(unit.browser, false);
    equal(unit.workspace, false);
});

test('feature areas add browser tests that exercise source through the server', () => {
    const editor = select('apps/web/src/components/editor/TextEditor.tsx');
    equal(editor.mode, 'incremental');
    equal(editor.integration, true);
    equal(editor.workspace, false);
    equal(editor.browser, true);
    deepEqual(editor.shards, [1]);
    deepEqual(editor.specs, [
        'editor-input-regressions.spec.ts',
        'editor-workflow.spec.ts',
        'workspace-roles.spec.ts'
    ]);
    const all = select(
        'apps/web/src/routes/api/auth/$.ts',
        'apps/web/src/components/media/MediaLayout.tsx',
        'apps/web/src/lib/wallEngine.ts'
    );
    equal(all.workspace, true);
    for (const spec of [
        'media-upload.spec.ts',
        'multi-wall.visual.spec.ts',
        'sign-in-flow.spec.ts'
    ]) {
        equal(all.specs.includes(spec), true);
    }
});

test('direct specs and screenshots select the corresponding browser files', () => {
    const direct = select(
        'apps/web/tests/e2e/status-pages.spec.ts',
        'apps/web/tests/e2e/__screenshots__/multi-wall.visual.spec.ts/screen-linux.png'
    );
    equal(direct.integration, false);
    deepEqual(direct.specs, ['multi-wall.visual.spec.ts', 'status-pages.spec.ts']);
    const workspace = select('apps/web/tests/e2e/workspace-roles.spec.ts');
    equal(workspace.workspace, true);
    equal(workspace.browser, false);
    equal(select('apps/web/src/components/editor/CollaborativeEditor.tsx').workspace, true);
});

test('shared, unsafe or uncovered changes use the full gates', () => {
    for (const path of [
        'bun.lock',
        'apps/web/package.json',
        'packages/auth/src/cookies.ts',
        'packages/ui/src/Button.tsx',
        'apps/web/src/server/workspace/git.ts',
        'apps/web/tests/support/harness.ts',
        'docker-compose.test.yml',
        'docs/demo/index.ts',
        '.github/workflows/ci.yml',
        'tooling/ci/select.mjs'
    ]) {
        const plan = select('apps/web/src/lib/editorHistory.ts', path);
        equal(plan.mode, 'full', path);
        equal(plan.browser && plan.integration && plan.workspace, true);
        deepEqual(plan.shards, [1, 2, 3]);
    }
    const deleted = parseDiff(
        'D\0apps/web/src/lib/editorHistory.ts\0A\0apps/web/src/lib/editorHistory2.ts\0'
    );
    equal(classifyChanges(deleted, specs).mode, 'full');
    equal(
        classifyChanges([{ path: 'apps/web/src/lib/editorHistory.ts', status: 'M' }], []).mode,
        'full'
    );
    throws(() => parseDiff('M\0'));
});

const base = 'a'.repeat(40);
const checked = 'b'.repeat(40);
const before = 'c'.repeat(40);
const head = 'd'.repeat(40);
const repository = 'example/project';
const pr = {
    number: 201,
    base: { sha: base },
    head: { sha: head, repo: { full_name: 'fork/project' }, ref: 'draft' }
};
const run = {
    id: 5,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    repository: { full_name: repository },
    head_repository: pr.head.repo,
    head_branch: pr.head.ref,
    head_sha: before,
    display_title: `PR 201 base ${base} merge ${checked}`,
    pull_requests: []
};

test('full regression triggers bypass draft history', async () => {
    for (const [eventName, action, draft] of [
        ['pull_request', 'ready_for_review', true],
        ['pull_request', 'synchronize', false],
        ['push', undefined, true],
        ['schedule', undefined, true],
        ['workflow_dispatch', undefined, true]
    ]) {
        const plan = await selectForEvent(
            { GITHUB_EVENT_NAME: eventName },
            { action, pull_request: { ...pr, draft } }
        );
        equal(plan.mode, 'full', eventName);
        equal(plan.browser && plan.integration && plan.workspace, true);
    }
});

test('only a successful earlier same-PR run supplies a baseline, including forks', () => {
    const selectRun = (...runs) => previousRun(runs, pr, '8', repository);
    const wrongPrTitle = `PR 202 base ${base} merge ${checked}`;
    deepEqual(
        selectRun(
            { ...run, id: 8 },
            { ...run, id: 7, conclusion: 'failure' },
            { ...run, id: 6, display_title: wrongPrTitle },
            run
        ),
        { head: before, merge: checked }
    );
    equal(selectRun({ ...run, head_repository: { full_name: 'somewhere/else' } }), null);
    equal(selectRun({ ...run, pull_requests: [{ number: 202 }] }), null);
    equal(selectRun({ ...run, display_title: 'Older workflow run without merge metadata' }), null);
    equal(selectRun({ ...run, display_title: `PR 201 base ${head} merge ${checked}` }, run), null);
    equal(selectRun({ ...run, head_sha: head }), null);
});

test('Playwright combines native discovery and mapped files without partial path matches', () => {
    const expression = new RegExp(
        browserFileFilter(
            {
                suites: [{ file: 'editor-workflow.spec.ts' }, { file: 'dir\\status-pages.spec.ts' }]
            },
            ['media-upload.spec.ts', 'editor-workflow.spec.ts']
        )
    );
    match('/checkout/apps/web/tests/e2e/media-upload.spec.ts', expression);
    match('C:\\checkout\\editor-workflow.spec.ts', expression);
    match('status-pages.spec.ts', expression);
    equal(expression.test('/checkout/old-media-upload.spec.ts'), false);
    equal(expression.test('/checkout/media-uploadXspec.ts'), false);
    throws(() => browserFileFilter({ suites: [] }, []));
});
