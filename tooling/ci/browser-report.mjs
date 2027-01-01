import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';

export default class BrowserReport {
    onBegin(_config, suite) {
        this.tests = suite.allTests();
    }

    onEnd() {
        const counts = { expected: 0, unexpected: 0, skipped: 0, flaky: 0 };
        const details = [];
        for (const test of this.tests ?? []) {
            const outcome = test.outcome();
            counts[outcome]++;
            if (outcome === 'expected') continue;
            const { file, line } = test.location;
            details.push(
                `- ${outcome} — ${test.parent.project()?.name} \`${relative(process.cwd(), file)}:${line}\``
            );
        }
        const { GITHUB_STEP_SUMMARY: path } = process.env;
        if (path)
            appendFileSync(
                path,
                [
                    '### Browser tests',
                    '',
                    ...Object.entries(counts).map(([name, count]) => `- ${name} — ${count}`),
                    '',
                    ...details,
                    ''
                ].join('\n')
            );
    }
}
