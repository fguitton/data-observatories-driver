import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const specName = /^[\w.-]+\.spec\.ts$/;
const config = 'apps/web/tests/playwright.config.ts';

export function browserFileFilter(report, mappedSpecs) {
    if (!Array.isArray(report.suites) || !Array.isArray(mappedSpecs)) {
        throw new Error('Invalid Playwright test inventory');
    }
    const affected = report.suites.map(({ file }) => basename(file.replaceAll('\\', '/')));
    const specs = [...new Set([...mappedSpecs, ...affected])];
    if (!specs.length || specs.some((spec) => !specName.test(spec))) {
        throw new Error('Missing or unexpected Playwright spec name');
    }
    // Playwright matches positional arguments as regexes against full file paths.
    return `(?:^|[/\\\\])(?:${specs.map((spec) => spec.replaceAll('.', '\\.')).join('|')})$`;
}

function run(env) {
    const requireFromWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
    const playwright = join(dirname(requireFromWeb.resolve('playwright/package.json')), 'cli.js');
    const args = [playwright, 'test', '--config', config];
    const shard = env.CI_BROWSER_SHARD ?? '1/1';
    let filter;
    if (env.BASELINE) {
        try {
            const discovery = spawnSync(
                process.execPath,
                [
                    ...args,
                    '--list',
                    '--reporter=json',
                    '--pass-with-no-tests',
                    `--only-changed=${env.BASELINE}`
                ],
                { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
            );
            if (discovery.status !== 0) {
                throw new Error(discovery.stderr || 'Playwright affected test discovery failed');
            }
            filter = browserFileFilter(
                JSON.parse(discovery.stdout),
                JSON.parse(env.CI_BROWSER_SPECS)
            );
        } catch (error) {
            console.warn(
                `Could not select affected Playwright specs. Running the full suite. ${error.message}`
            );
        }
    }
    const result = spawnSync(
        process.execPath,
        [
            ...args,
            `--shard=${shard}`,
            ...(env.GITHUB_STEP_SUMMARY
                ? ['--reporter=dot,html,./tooling/ci/browser-report.mjs']
                : []),
            ...(filter ? [filter] : [])
        ],
        { stdio: 'inherit' }
    );
    if (result.error) throw result.error;
    return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = run(process.env);
}
