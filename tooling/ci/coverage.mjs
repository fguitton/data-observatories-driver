import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const categories = {
    Workspace: /workspace/i,
    Publishing: /publish|release/i,
    Storage: /storage|seaweed|assetArchive/i,
    Cluster: /cluster/i
};
const sourceRoots = ['apps/web/src', 'packages'];
const commitId = /^[0-9a-f]{40}$/;

function isSource(path) {
    return (
        /^(?:apps\/web|packages\/[^/]+)\/src\/.+\.[cm]?[jt]sx?$/.test(path) &&
        !/\.(?:d|test|spec)\.[cm]?[jt]sx?$/.test(path) &&
        !/(?:^|\/)(?:__tests__|__mocks__|fixtures|node_modules)\/|\/routeTree\.gen\.ts$/.test(path)
    );
}

export function parseLcov(report, root = process.cwd()) {
    const files = new Map();
    let lines;

    for (const entry of report.split(/\r?\n/)) {
        if (entry.startsWith('SF:')) {
            const path = relative(
                root,
                resolve(root, entry.slice(3).replaceAll('\\', '/'))
            ).replaceAll('\\', '/');
            lines = isSource(path) ? (files.get(path) ?? new Map()) : undefined;
            if (lines) files.set(path, lines);
        } else if (entry === 'end_of_record') {
            lines = undefined;
        } else if (lines && entry.startsWith('DA:')) {
            const [, number, hits] = /^DA:([1-9]\d*),(\d+)(?:,.*)?$/.exec(entry) ?? [];
            if (number)
                lines.set(Number(number), Math.max(lines.get(Number(number)) ?? 0, Number(hits)));
        }
    }

    for (const [path, lines] of files) {
        if (!lines.size) files.delete(path);
    }
    if (!files.size) throw new Error('LCOV contains no measured Studio source lines');
    return files;
}

export function parseChangedLines(patch) {
    const files = new Map();
    let path;
    let inHeader = false;

    for (const line of patch.split('\n')) {
        if (line.startsWith('diff --git ')) {
            inHeader = true;
            path = undefined;
        } else if (inHeader && line.startsWith('+++ ')) {
            const name = line.slice(4).split('\t', 1)[0];
            const target = name.startsWith('"')
                ? JSON.parse(
                      name.replace(
                          /\\[\\av]/g,
                          (escape) => ({ '\\a': '\\u0007', '\\v': '\\u000b' })[escape] ?? escape
                      )
                  )
                : name;
            path = target.startsWith('b/') ? target.slice(2) : undefined;
            inHeader = false;
        } else if (path && isSource(path)) {
            const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
            if (!hunk) continue;
            const start = Number(hunk[1]);
            const length = Number(hunk[2] ?? 1);
            if (!length) continue;
            const ranges = files.get(path) ?? [];
            ranges.push([start, start + length]);
            files.set(path, ranges);
        }
    }
    return files;
}

function totals(files, changed) {
    const rows = Object.fromEntries(
        ['Total', ...Object.keys(categories)].map((name) => [name, [0, 0]])
    );
    for (const [path, lines] of files) {
        const ranges = changed?.get(path);
        if (changed && !ranges) continue;
        const matching = [
            'Total',
            ...Object.keys(categories).filter((name) => categories[name].test(path))
        ];
        for (const [line, hits] of lines) {
            if (ranges && !ranges.some(([start, end]) => line >= start && line < end)) continue;
            for (const name of matching) {
                rows[name][0] += Number(hits > 0);
                rows[name][1]++;
            }
        }
    }
    return rows;
}

export function lostCoverage(current, baseline, edited) {
    const losses = new Map();
    for (const [path, lines] of baseline) {
        if (edited.has(path)) continue;
        const measured = current.get(path);
        const uncovered = [...lines].filter(([line, hits]) => hits > 0 && !measured?.get(line));
        if (uncovered.length)
            losses.set(
                path,
                uncovered.map(([line]) => line).sort((a, b) => a - b)
            );
    }
    return losses;
}

function git(...args) {
    return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

function changedOnPullRequest(env, head) {
    if (env.GITHUB_EVENT_NAME !== 'pull_request' && !env.COVERAGE_BASE_REF) return undefined;
    const base =
        env.COVERAGE_BASE_REF ??
        JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).pull_request?.base?.sha;
    if (!commitId.test(base)) throw new Error('PR coverage requires a valid base commit SHA');
    const mergeBase = git('merge-base', base, head).trim();
    return parseChangedLines(
        git(
            '-c',
            'core.quotePath=false',
            'diff',
            '--no-ext-diff',
            '--no-textconv',
            '--no-color',
            '--src-prefix=a/',
            '--dst-prefix=b/',
            '--find-renames',
            '--diff-filter=AMRT',
            '--unified=0',
            '--inter-hunk-context=0',
            mergeBase,
            head,
            '--',
            ...sourceRoots
        )
    );
}

function readBaseline(path, head) {
    if (!path) return undefined;
    try {
        const { commit, lcov } = JSON.parse(readFileSync(path, 'utf8'));
        if (!commitId.test(commit) || git('merge-base', commit, head).trim() !== commit) {
            return undefined;
        }
        const edited = new Set(
            git(
                'diff',
                '--no-renames',
                '--name-only',
                '-z',
                commit,
                head,
                '--',
                ...sourceRoots
            ).split('\0')
        );
        return { commit, files: parseLcov(lcov), edited };
    } catch (error) {
        if (error.code !== 'ENOENT')
            console.warn(`Could not use the main coverage baseline: ${error.message}`);
        return undefined;
    }
}

function writeBaseline(path, commit, files) {
    const lcov = [...files]
        .map(([path, lines]) =>
            [
                `SF:${path}`,
                ...[...lines].map(([line, hits]) => `DA:${line},${hits > 0 ? 1 : 0}`),
                'end_of_record'
            ].join('\n')
        )
        .join('\n');
    writeFileSync(path, JSON.stringify({ commit, lcov }));
}

function formatRate([covered, measured]) {
    return measured ? `${covered}/${measured} (${((100 * covered) / measured).toFixed(1)}%)` : '—';
}

function displayPath(path) {
    return `<code>${path.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\n', '\\n')}</code>`;
}

function summarize(current, changed, baseline, losses) {
    const overall = totals(current);
    const main = baseline && totals(baseline.files);
    const changedTotals = changed && totals(current, changed);
    const columns = ['Area', 'Unit lines'];
    if (changedTotals) columns.push('PR changed lines');
    if (main) columns.push('Main baseline');
    const tableRow = (cells) => `| ${cells.join(' | ')} |`;
    const summary = [
        '## Unit line coverage',
        '',
        tableRow(columns),
        tableRow(columns.map(() => '---'))
    ];
    for (const [name, counts] of Object.entries(overall)) {
        const row = [name, formatRate(counts)];
        if (changedTotals) row.push(formatRate(changedTotals[name]));
        if (main) row.push(formatRate(main[name]));
        summary.push(tableRow(row));
    }
    if (changed) {
        const missing = [...changed.keys()].filter((path) => !current.has(path));
        summary.push(
            '',
            `Bun did not report coverage for ${missing.length} of ${changed.size} changed source files.`
        );
        for (const path of missing.slice(0, 20)) summary.push(`- ${displayPath(path)}`);
        if (missing.length > 20) summary.push(`- ${missing.length - 20} more`);
    }
    summary.push('');
    if (!baseline) {
        summary.push('No usable main baseline. The regression gate was skipped.');
    } else if (!losses.size) {
        summary.push(
            `No coverage lost in unchanged files since main commit \`${baseline.commit.slice(0, 12)}\`.`
        );
    } else {
        summary.push(
            `**Coverage regression in ${losses.size} unchanged files** since main commit \`${baseline.commit.slice(0, 12)}\`.`,
            ''
        );
        for (const [path, lines] of [...losses].slice(0, 20)) {
            const extra = lines.length > 20 ? ` and ${lines.length - 20} more` : '';
            summary.push(`- ${displayPath(path)} lines ${lines.slice(0, 20).join(', ')}${extra}`);
        }
        if (losses.size > 20) summary.push(`- ${losses.size - 20} more files`);
    }
    return `${summary.join('\n')}\n`;
}

function run(env) {
    const head = git('rev-parse', 'HEAD').trim();
    const files = parseLcov(readFileSync(env.COVERAGE_LCOV ?? 'coverage/lcov.info', 'utf8'));
    const changed = changedOnPullRequest(env, head);
    const baseline = readBaseline(env.COVERAGE_BASELINE, head);
    const losses = baseline ? lostCoverage(files, baseline.files, baseline.edited) : new Map();
    const summary = summarize(files, changed, baseline, losses);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
    console.log(summary);
    if (losses.size) return 1;
    if (env.COVERAGE_SNAPSHOT) writeBaseline(env.COVERAGE_SNAPSHOT, head, files);
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = run(process.env);
}
