import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const shaPattern = /^[a-f0-9]{40}$/;
const runTitle = /^PR (\d+) base ([a-f0-9]{40}) merge ([a-f0-9]{40})$/;
const browserRoot = 'apps/web/tests/e2e/';
const specPattern = /^[\w.-]+\.spec\.ts$/;
const workspaceOnlySpecs =
    /^(?:code-diff|workspace-(?:application|continuous|debug|live|push|release|roles|views))\.spec\.ts$/;
const workspaceAndBrowserSpecs = /^(?:editor-convergence|mixed-slides|save-version)\.spec\.ts$/;
const restoredSpec = 'workspace-restored.spec.ts';
const clusteredEditor =
    /^apps\/web\/src\/(?:components\/editor\/CollaborativeEditor\.|lib\/(?:editorEngine\.|editorStore\.engine\.))/;
const docs = /^(?:docs\/.+|README|CONTRIBUTING|CHANGELOG)\.(?:md|mdx)$/;
const unit = /^(?:apps\/web\/(?:src|tests\/unit)|packages\/db\/src)\/.+\.test\.[cm]?[jt]sx?$/;

// Match specific feature paths. Cross-cutting code, test fixtures, configuration,
// lockfiles and anything that has no explicit mapping use the full gates.
const features = [
    {
        source: /^apps\/web\/src\/(?:components\/editor\/|lib\/editor[A-Z]|routes\/_auth\/quarry\/editor\/)/,
        specs: /^(?:editor-|eraser\.|text-|rectangle-corner-|viewer-editor\.|save-version\.|rendering\.|project-surfaces\.|code-diff\.|stage-geometry\.|workspace-|signage-autosave\.)/,
        workspace: false
    },
    {
        source: /^apps\/web\/src\/(?:routes\/api\/auth\/|lib\/(?:authMessages|returnTo)\.|routes\/(?:sign-in|sign-up)\.)/,
        specs: /^(?:sign-in-|admin-auth\.|access-tokens\.|allowed-domains\.|account-preferences\.|roles\.|room-safety\.|run-access\.|test-run-access\.|editor-ownership\.|gallery-bind-permissions\.|project-refusal\.|project-admin-regressions\.|device-boundaries\.|application-posture\.|workspace-roles\.)/,
        workspace: true
    },
    {
        source: /^apps\/web\/src\/(?:components\/media\/|routes\/api\/uploads\/|lib\/(?:media[A-Z]|jobs\/media[A-Z])|server\/media[A-Z]|routes\/admin\/media\.|routes\/_auth\/quarry\/projects\/\$projectId\/media\.)/,
        specs: /^(?:media-|image-|named-assets\.|editor-media-|mixed-slides\.|rendering\.|workspace-application\.|workspace-release\.|external-web-capture\.|application-posture\.)/,
        workspace: true
    },
    {
        source: /^apps\/web\/src\/(?:components\/(?:wall\/|operations\/wall)|lib\/(?:wall[A-Z]|screenRecovery\.)|routes\/(?:wall\/|admin\/walls\/|api\/wall\/)|server\/wall[A-Zs])/,
        specs: /^(?:multi-wall\.|rendering\.|gallery-|controller|device-boundaries\.|signage-|operations-|live-screen-count\.|presentation-stop\.|stage-geometry\.|project-surfaces\.|external-web-capture\.|workspace-|application-posture\.)/,
        workspace: true
    }
];

const full = (reason) => ({
    mode: 'full',
    reason,
    integration: true,
    workspace: true,
    browser: true,
    specs: [],
    shards: [1, 2, 3]
});

export function parseDiff(diff) {
    const entries = diff.split('\0');
    if (entries.pop() !== '' || entries.length % 2 !== 0) throw new Error('Invalid Git diff');
    const changes = [];
    for (let i = 0; i < entries.length; i += 2) {
        changes.push({ status: entries[i], path: entries[i + 1] });
    }
    return changes;
}

export function classifyChanges(changes, browserSpecs) {
    const sourceChanges = changes.filter(({ path }) => !docs.test(path));
    const plan = {
        mode: sourceChanges.length ? 'incremental' : 'docs',
        reason: sourceChanges.length ? 'known affected areas' : 'documentation or empty diff',
        integration: false,
        workspace: false,
        browser: false,
        specs: [],
        shards: [1]
    };
    const specs = new Set();
    const knownSpecs = new Set(browserSpecs);
    const includeSpec = (spec) => {
        if (spec === restoredSpec) return;
        const workspaceOnly = workspaceOnlySpecs.test(spec);
        plan.workspace ||= workspaceOnly || workspaceAndBrowserSpecs.test(spec);
        if (!workspaceOnly) specs.add(spec);
    };
    for (const { status, path } of sourceChanges) {
        // The affected-test graphs may omit dependencies removed in this revision.
        if (status !== 'A' && status !== 'M') return full('non-additive source change');
        if (unit.test(path)) continue;
        const directSpec = path.startsWith(browserRoot) ? path.slice(browserRoot.length) : '';
        const snapshotSpec = directSpec.match(/^__screenshots__\/([^/]+\.spec\.ts)\/[^/]+$/)?.[1];
        const spec = snapshotSpec ?? directSpec;
        if (specPattern.test(spec) && knownSpecs.has(spec)) {
            if (spec === restoredSpec) return full('workspace restore drill change');
            includeSpec(spec);
            continue;
        }
        const mapped = features.filter(({ source }) => source.test(path));
        if (!mapped.length) return full('shared or unmapped change');
        for (const feature of mapped) {
            const matches = browserSpecs.filter((file) => feature.specs.test(file));
            if (!matches.length) return full('missing mapped browser tests');
            for (const file of matches) includeSpec(file);
            plan.workspace ||= feature.workspace || clusteredEditor.test(path);
        }
        plan.integration = true;
    }
    plan.specs = [...specs].sort((left, right) => left.localeCompare(right, 'en'));
    plan.browser = specs.size > 0;
    return plan;
}

export function previousRun(runs, pr, currentRun, repository) {
    // Fork PRs can have an empty pull_requests array in the Actions API. The
    // workflow records the PR number, base and checked merge in the run title.
    for (const run of runs) {
        if (
            Number(run.id) >= Number(currentRun) ||
            run.event !== 'pull_request' ||
            run.status !== 'completed' ||
            run.conclusion !== 'success' ||
            run.repository?.full_name !== repository ||
            run.head_repository?.full_name !== pr.head.repo?.full_name ||
            run.head_branch !== pr.head.ref
        )
            continue;
        const title = run.display_title?.match(runTitle);
        if (!title || Number(title[1]) !== pr.number) continue;
        if (
            run.pull_requests?.length &&
            !run.pull_requests.some(({ number }) => number === pr.number)
        )
            continue;
        if (
            title[2] !== pr.base.sha ||
            !shaPattern.test(run.head_sha) ||
            run.head_sha === pr.head.sha
        )
            return null;
        return { head: run.head_sha, merge: title[3] };
    }
    return null;
}

function git(...args) {
    return execFileSync('git', args, {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout: 45000,
        stdio: ['ignore', 'pipe', 'pipe']
    }).trimEnd();
}

function verifyMerge(merge, base, head) {
    const [commit, first, second, extra] = git('rev-list', '--parents', '-n', '1', merge).split(
        ' '
    );
    return commit === merge && first === base && second === head && !extra;
}

async function recentRuns(env, pr) {
    const url = new URL(
        `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/actions/workflows/${env.CI_WORKFLOW}/runs`
    );
    url.search = new URLSearchParams({
        branch: pr.head.ref,
        event: 'pull_request',
        status: 'success',
        per_page: '100'
    });
    const response = await fetch(url, {
        headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${env.CI_ACTIONS_TOKEN}`
        },
        signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`Actions history returned HTTP ${response.status}`);
    return (await response.json()).workflow_runs;
}

export async function select(env, event) {
    const pr = event.pull_request;
    if (
        env.GITHUB_EVENT_NAME !== 'pull_request' ||
        !pr?.draft ||
        event.action === 'ready_for_review'
    )
        return full('full regression trigger');
    if (![pr.base.sha, pr.head.sha, env.GITHUB_SHA].every((sha) => shaPattern.test(sha)))
        return full('invalid pull request revision');

    try {
        if (
            git('rev-parse', 'HEAD') !== env.GITHUB_SHA ||
            !verifyMerge(env.GITHUB_SHA, pr.base.sha, pr.head.sha)
        )
            return full('unexpected checked-out merge');
        const prior = previousRun(
            await recentRuns(env, pr),
            pr,
            env.GITHUB_RUN_ID,
            env.GITHUB_REPOSITORY
        );
        if (!prior) return full('no usable successful run for this pull request and base');
        git('merge-base', '--is-ancestor', prior.head, pr.head.sha);
        if (event.before) {
            if (!shaPattern.test(event.before)) return full('invalid preceding head');
            git('merge-base', '--is-ancestor', event.before, pr.head.sha);
        }
        try {
            git('cat-file', '-e', `${prior.merge}^{commit}`);
        } catch {
            git('fetch', '--no-tags', 'origin', prior.merge);
        }
        if (!verifyMerge(prior.merge, pr.base.sha, prior.head))
            return full('previous run did not check the expected merge');
        const changes = parseDiff(
            git('diff', '--no-renames', '--name-status', '-z', prior.merge, 'HEAD', '--')
        );
        const specs = git('ls-files', '-z', '--', browserRoot)
            .split('\0')
            .map((file) => file.slice(browserRoot.length))
            .filter((file) => specPattern.test(file));
        const selection = classifyChanges(changes, specs);
        return selection.mode === 'full' ? selection : { ...selection, baseline: prior.merge };
    } catch {
        return full('could not verify Actions history or Git comparison');
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const env = process.env;
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    const plan = await select(env, event);
    // A full run checks the entire PR. A verified incremental run need not
    // repeat a successful restore drill for an unrelated edit.
    const restore =
        env.CI_WORKFLOW === 'workspace-acceptance.yml' &&
        env.GITHUB_EVENT_NAME === 'pull_request' &&
        Boolean(
            git(
                'diff',
                '--name-only',
                plan.baseline ?? 'HEAD^1',
                'HEAD',
                '--',
                browserRoot + restoredSpec,
                browserRoot + '__screenshots__/' + restoredSpec + '/'
            )
        );
    console.log(`CI scope: ${plan.mode} (${plan.reason})`);
    for (const [key, value] of Object.entries({ ...plan, restore })) {
        appendFileSync(
            env.GITHUB_OUTPUT,
            `${key}=${Array.isArray(value) ? JSON.stringify(value) : value}\n`
        );
    }
}
