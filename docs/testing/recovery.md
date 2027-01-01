# Workspace recovery drills

The [Workspace acceptance workflow](../../.github/workflows/workspace-acceptance.yml) runs all
four drills nightly at 02:43 UTC. Before a release, open **Actions → Workspace acceptance → Run
workflow** and choose the release candidate ref. Check the standard acceptance job and each
recovery job before releasing. Standard acceptance includes the external application rehearsal
and the replicated SeaweedFS archive smoke test.

Each drill runs on a separate Ubuntu runner with its own loopback services and disposable data.
On PRs, the recovery matrix runs only the restore drill, and only when the PR merge changes
`workspace-restored.spec.ts` or its snapshots. Incremental runs compare against the last verified
workspace run so unrelated updates need not repeat the drill. Draft affected-test selection also routes
workspace-only specs to Linux workspace acceptance. Specs with both portable and workspace
scenarios run in both environments.

| Drill        | What it verifies                                                                                                                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--balanced` | A worker partition, two HAProxy listeners, gateway drain and rejoin, and collaborative editing through the balancers.                                                                                      |
| `--handover` | A real transcode during drain, worker and service takeover, and a playback client reconnecting to a surviving gateway.                                                                                     |
| `--restore`  | A release with shared uploads, clean gateway shutdown, a checksummed archive restored into fresh MongoDB and SeaweedFS storage, and a browser check of the recovered release and its advancing checkpoint. |
| `--outage`   | The restore drill with its own MongoDB container and a two-second MongoDB and SeaweedFS interruption during gateway shutdown.                                                                              |

The restore and outage jobs verify the SHA-256 of the pinned SeaweedFS release before extracting
`weed`, including when the archive comes from the Actions cache. Playwright runs with zero
retries and a drill fails if its selected tests are skipped. For a failure, open the job log and
download its `workspace-recovery-<drill>` artifact for the script log and any Playwright traces,
screenshots, or videos produced by that job. The jobs run independently so a failure in one
drill still leaves results from the others.

## Run locally

Use a disposable Ubuntu 26.04 build host with Node.js 26, the repository's Bun version and
installed dependencies, Playwright Chromium and its system libraries, Docker Compose,
Bubblewrap, FFmpeg and ffprobe. Install HAProxy for `--balanced`. For `--restore` and `--outage`,
verify the SeaweedFS release against the SHA-256 in the workflow and put its `weed` binary on
`PATH`. Run from the repository root, one drill at a time because they share ports and browser
fixtures.

```bash
docker compose -f docker-compose.test.yml up -d --wait mongo
docker compose -f docker-compose.test.yml run --rm mongo-init
export VIZZY_TEST_MONGO='mongodb://127.0.0.1:37017/vizzy?replicaSet=rs0&directConnection=true'

bash tooling/testing/workspace-acceptance.sh --balanced
bash tooling/testing/workspace-acceptance.sh --handover
bash tooling/testing/workspace-acceptance.sh --restore
docker compose -f docker-compose.test.yml down -v

bash tooling/testing/workspace-acceptance.sh --outage
```

The outage drill provisions and removes its own MongoDB instance on port 29478. See
[Cluster staging](../CLUSTER_STAGING.md) for the partition and retirement procedures.
