import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const { XMLParser } = createRequire(new URL('../../apps/web/package.json', import.meta.url))(
    'fast-xml-parser'
);

// Minimum database-backed cases in each file. Keep these distinct from the suites
// which deliberately run their cases in child processes and skip the parent copies.
const required = new Map([
    ['apps/web/src/server/cluster/runtime.test.ts', 1],
    ['apps/web/src/server/timingArchive.test.ts', 2],
    ['apps/web/tests/unit/editingHold.test.ts', 3],
    ['packages/db/src/collections/audits.db.test.ts', 2],
    ['packages/db/src/collections/commits.workingCopy.db.test.ts', 2],
    ['packages/db/src/collections/roles.collection.test.ts', 1]
]);

export function unitReport(xml, full) {
    const parser = new XMLParser({
        ignoreAttributes: false,
        attributeNamePrefix: '',
        isArray: (name) => name === 'testsuite'
    });
    const root = parser.parse(xml).testsuites;
    if (!root?.testsuite?.length) throw Error('Missing Bun test suites');
    const suites = new Map(root.testsuite.map((s) => [s.file.replaceAll('\\', '/'), s]));
    const missing = [];
    for (const [file, minimum] of required) {
        const suite = suites.get(file);
        if (!suite && !full) continue;
        if (!suite || Number(suite.tests) < minimum || Number(suite.skipped) > 0)
            missing.push(file);
    }
    const lines = [
        '### Unit and migration tests',
        '',
        `${root.tests} cases, ${root.skipped} skipped. Counts exclude child-process results.`,
        '',
        'Some parent cases run in isolated child processes. Review unexpected skips below.',
        ''
    ];
    for (const [file, suite] of suites) {
        if (Number(suite.skipped)) lines.push(`- \`${file}\` — ${suite.skipped} skipped`);
    }
    if (missing.length) throw Error('Missing or skipped database cases in ' + missing.join(', '));
    return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [, , path, mode] = process.argv;
    // Bun exits successfully without writing JUnit when --changed selects no tests.
    if (mode === 'incremental' && !existsSync(path)) console.log('No unit tests selected by Bun.');
    else console.log(unitReport(readFileSync(path, 'utf8'), mode === 'full'));
}
