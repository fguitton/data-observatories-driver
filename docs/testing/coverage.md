# Unit line coverage

Full CI runs the complete Bun unit suite with LCOV enabled. After the suite passes, the reporting action adds overall and per-area line coverage to the job summary. The four areas are Workspace, Publishing, Storage, and Cluster. They group source by path and can overlap. For example, `apps/web/src/server/workspace/releaseObjects.ts` appears under both Workspace and Publishing. The overall count includes each measured line once.

The report includes instrumented JavaScript and TypeScript under `apps/web/src` and `packages/*/src`. It excludes tests, mocks, fixtures, declarations, and the generated route tree. Rates use Bun's `DA` line records. Bun can omit a module entirely when no unit test loads it, so the overall rates describe the measured source.

On pull requests, the report intersects Bun's measured lines with added and modified lines in the Git diff from the merge base to the tested checkout. It lists changed source files missing from LCOV separately. A dash means there were no measured lines for that row. Changed-line coverage is informational during rollout.

Successful coverage runs on `main` save a baseline in the Actions cache. A baseline must come from an ancestor of the tested checkout. The gate fails if any previously covered line in a source file with identical contents loses coverage, including when Bun stops reporting the file. The summary names the affected files and lines. Edits, renames, and deletions are excluded from that comparison. A missing, expired, or unusable baseline skips the regression gate. A missing or empty current LCOV report fails the coverage step.

Run from the repository root with the same dependencies and test services as full CI.

```sh
bun run test:unit --coverage --coverage-reporter=lcov --coverage-dir=coverage
node tooling/ci/coverage.mjs
```

Set `COVERAGE_BASE_REF` to a base commit SHA to include the committed diff in a local report. Set `COVERAGE_SNAPSHOT` to a writable file path to save a local baseline, and use that file as `COVERAGE_BASELINE` when reporting another run. The CI action accepts no inputs and requires the full Git history to resolve the PR base and cached revision.
