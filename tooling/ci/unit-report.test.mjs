import { match, throws } from 'node:assert/strict';
import { test } from 'node:test';

import { unitReport } from './unit-report.mjs';

const xml = (file, skipped) =>
    `<testsuites tests="3" skipped="${skipped}"><testsuite file="${file}" tests="3" skipped="${skipped}"/></testsuites>`;

test('database suites cannot disappear on a full run or skip on a targeted run', () => {
    const file = 'apps/web/tests/unit/editingHold.test.ts';
    match(unitReport(xml(file, 0), false), /3 cases/);
    throws(() => unitReport(xml(file, 2), false), /editingHold/);
    throws(() => unitReport(xml(file, 0), true), /roles.collection/);
    match(unitReport(xml('isolated.test.ts', 2), false), /isolated.test.ts/);
});
