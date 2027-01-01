# CI checks and caching

| Trigger                                                                                      | Checks                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Draft PR with a verified previous run                                                        | Lint, formatting, agent types and affected unit tests. Changes to mapped browser features or specs run affected Playwright tests. Relevant source changes also run the integration or workspace acceptance checks. |
| Documentation-only draft update with a verified previous run                                 | Git whitespace check.                                                                                                                                                                                              |
| Draft PR without a usable baseline, or with shared, dependency, CI or unmapped changes       | Full gates.                                                                                                                                                                                                        |
| Ready for review, non-draft PR, push to `main` or `develop`, manual run, or nightly schedule | Full gates in CI and Workspace acceptance.                                                                                                                                                                         |

New runs cancel superseded runs of the same PR and workflow. CI and Workspace acceptance each
look for their own latest successful run of that PR via the read-only Actions API. The run title
records the PR number, base SHA and tested merge SHA, including for fork PRs. The selector checks
the fork and branch identities, verifies that the last checked PR head precedes the current head,
and confirms both merge commits have the same base parent. It compares the two tested merge trees.
A changed base, unavailable history, rewritten branch history or missing merge object falls back
to the full gates. Runs from before this selector have no merge metadata, so the rollout runs the
full gates.

Bun 1.5 runs unit tests with `--changed` against the previous tested merge. Playwright combines its
`--only-changed` file inventory with direct spec and snapshot changes and the feature mappings in
`tooling/ci/select.mjs`. The mappings cover changes in the editor, authentication, media and wall
features because browser tests often do not import the app source they exercise. Source deletions,
renames and file-type changes take the full path. Changes to specs that require a workspace
gateway go to Workspace acceptance.

Quality and harness work run in parallel. A single Buildx job builds the harness web image using
the GitHub Actions layer cache. Integration runs once. On full runs, three Playwright jobs each
load the same image and start a fresh Compose stack with their own MongoDB and fixtures. Each shard
keeps one Playwright worker and publishes a separate report with its test results. The
`security-harness` check reports the outcome of the required integration and browser jobs.
Workspace acceptance continues to use its separate Linux and clustered-gateway fixtures.

Bun's download cache is scoped by OS, architecture, Bun version, install scope and lockfile.
Turbo's local cache persists across runs and its web build hashes `VITE_GIT_SHA` from the checked-out
revision. The Playwright cache follows the installed package version, runner distribution and
browser set. Workspace acceptance verifies the pinned SeaweedFS archive checksum on every run
before extraction, including on a cache hit.

Run `node --test tooling/ci/*.test.mjs` to verify the selector and
`actionlint -config-file tooling/ci/actionlint.yml .github/workflows/ci.yml .github/workflows/workspace-acceptance.yml`
to validate these workflows.

## Reading a green run

Start with the assurance summary in the CI run. It reports job outcomes for the selected scope.
A green incremental run only covers the selected changes. Check the scope log, the unit summary,
each browser shard and the separate Workspace acceptance workflow before assessing a release.

| Area                                               | Evidence on a full run                                                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Account identity                                   | The integration suite checks that each seeded account resolves to its expected platform role. Project access is tested separately in Playwright.             |
| Role migration, audit retention and working copies | The quality job supplies the same disposable replica set to both MongoDB test conventions. The JUnit report rejects missing or skipped required suites.      |
| Cluster state                                      | Unit tests exercise heartbeat expiry, editing holds and timing archives. Workspace acceptance checks changes across two gateways.                            |
| Publishing and media                               | The browser summaries list skipped and flaky scenarios by file and line. Open the shard report for the failed attempt and trace, even when its retry passed. |
| Deployment and recovery                            | The Debian job verifies the signed package lifecycle. Replacement tests upgrades. See [recovery drills](recovery.md) for failover and restore exercises.     |
| Unit coverage                                      | See [coverage reporting](coverage.md) for the measured code, changed lines, and baseline rules.                                                              |

Some Bun suites run a second process to isolate module state. The parent marks the inner cases
skipped and checks the child result. The summary reports parent counts only. Investigate new
skips before adding exceptions. Keep the required database file list in `tooling/ci/unit-report.mjs`
in sync with any file splits or renames.

## Dependency review

Review outstanding updates weekly and before a release. Run `bun outdated --recursive` with the
pinned Bun version. Check the Actions tags, container tags, runtime pins and archive checksums
alongside the package catalog. Record any holds with the peer or runtime constraint and the
condition for revisiting it. Update the lockfile and matching build and test pins together.
Confirm a frozen install, full CI, workspace acceptance and the relevant recovery drills before release.
