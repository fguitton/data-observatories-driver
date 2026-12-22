# Shared media and SeaweedFS

## Deployment recommendation

Three independent hosts can each run Vizzy and one SeaweedFS master, volume server, filer and S3 gateway. Use separate service accounts and resource limits, dedicated storage disks and enough remaining CPU, RAM, disk throughput and network capacity to handle a full wall launch after losing any one host. Keep FFmpeg and Sharp scratch traffic away from volume disks. Schedule a simultaneous gateway and volume restart drill before production.

| Connection                        | Allowed path                                                           |
| --------------------------------- | ---------------------------------------------------------------------- |
| Browsers, screens and controllers | Existing load balancers to Vizzy over HTTPS and WSS                    |
| Vizzy and image workers           | Private HTTPS S3 endpoint with health checks across gateways           |
| SeaweedFS peers                   | Private service network only, including required HTTP and gRPC traffic |
| Metadata                          | Filers to a shared highly available metadata store                     |
| Administration                    | Restricted management access only                                      |

Do not expose filer, master, volume or S3 administration endpoints through the public balancers. Use service authentication and encrypted internal traffic. See [SeaweedFS security](https://github.com/seaweedfs/seaweedfs/wiki/Security-Overview) and [production setup](https://github.com/seaweedfs/seaweedfs/wiki/Production-Setup).

Use three master voters on different hosts. Use real failure-domain labels. With one volume server per host in one rack, placement `001` stores a second copy on another server in the rack. Placement `010` needs two different racks in the same data center. The local test simulates racks on one computer. Confirm placement on the actual bucket, monitor under-replication and plan repairs. See [replication semantics](https://github.com/seaweedfs/seaweedfs/wiki/Replication).

SeaweedFS [supports MongoDB for filer metadata](https://github.com/seaweedfs/seaweedfs/blob/master/weed/command/scaffold/filer.toml). Evaluate a separate database and restricted account on the existing replica set. Load test the extra metadata operations alongside binding and job leases. Avoid separate uncoordinated embedded stores on each filer. Back up both metadata and volumes and test restoration.

## Enable shared media

Operate SeaweedFS separately from the Vizzy supervisor. A stable, private S3 origin can front multiple gateways. Vizzy does not provision the storage cluster or control replication, placement or upgrades.

### Agent deployments

Use the normal MongoDB `config` collection for shared connection settings. The agent resolves the single encrypted `storage.s3` record during setup and writes the resolved settings into the service environment files with mode 0600. Workers receive only their own settings. The cluster encryption key remains outside the storage record. The settings are deployment-wide and are never exposed as project inputs.

1. For the first node, provide the values below during `sudo vizzy setup`. If the record is absent, setup retains the existing environment-based behaviour. Run `sudo vizzy storage-import` once on a configured S3 node to create the encrypted record. This command refuses to replace an existing record.
2. Subsequent `sudo vizzy setup` calls obtain the S3 settings from the collection. Existing environment-only nodes can opt in with `sudo vizzy storage-sync` followed by `sudo vizzy restart` on each node in turn. Verify service readiness before proceeding.
3. On managed nodes, `sudo vizzy activate` resolves the record again. A service restart alone and rollback reuse the local settings. For credential rotation, update the encrypted record with the configuration service and sync each node before revoking the previous credentials. No live switch occurs. A missing managed record, decryption failure, or conflicting endpoint or bucket stops resolution. A destination change requires an offline migration and fresh provisioning.
4. Direct container deployments still use environment values. The agent owns discovery and rendering. No per-request database read or storage admin account is required.

Create a dedicated private bucket. Allow bucket HEAD and object read, conditional create, write and delete. On first adoption the gateway writes a unique temporary object, reads it back, checks that a duplicate conditional write is refused, then deletes it and checks removal. Permit these operations under `assets/.vizzy-check-*`. A read-only preflight never creates this object. Allow conditional creation and reads of `vizzy/library-identity`. Version 7 pairs this object with a random identifier in MongoDB. Retain it in backups and exclude it from lifecycle deletion. On the first upgrade of an already pinned V2 bucket, allow time for a read-only inventory before Vizzy creates the marker. Subsequent starts check the bucket and read the marker without writing. A missing or mismatched identity blocks startup, including forced maintenance. Restore the matching database and bucket together. Never create a marker by hand. In Operations, check **Capacity** for storage failures on a running gateway. For a blocked start, inspect the gateway log for access denial, an unavailable bucket or a destination mismatch. Screenshot cleanup also deletes its previous generated assets. The test uses disposable credentials.

| Variable                | Example             |
| ----------------------- | ------------------- |
| VIZZY_S3_ENDPOINT       | https://s3.internal |
| VIZZY_S3_BUCKET         | vizzy-staging       |
| VIZZY_S3_REGION         | us-east-1           |
| VIZZY_S3_ACCESS_KEY     | Inject at runtime   |
| VIZZY_S3_SECRET_KEY     | Inject at runtime   |
| IMAGE_DEEP_ZOOM_NODE_ID | staging-image-pool  |

The installation records a non-secret storage.destination value in MongoDB. It identifies local mode or hashes the normalized S3 endpoint origin and bucket. Credentials can rotate independently. For an existing environment-only installation verify these values before the first upgraded gateway or worker starts, since the elected gateway establishes the record after checking the library. For encrypted storage.s3, sync the agent settings before starting the gateway. The gateway saves a provisional destination on the installation record before applying changes. It retains that identity across interruptions. Restart with the same storage settings. If a pre-7 transfer stopped without a unique destination record or queued shared pool, complete that transfer with its original binaries and settings or restore the pre-upgrade backup. Only the gateway commits the destination after verification. The worker needs only its resolved settings and a matching record. It checks again on health updates.

This guard detects conflicting starts, including changes in environment files. The destination hash cannot distinguish local directories or protect against older running binaries. The separate library identity detects an empty or unrelated bucket behind the same address. A replica containing the same marker may still have incomplete data. Stop writers for migration. The media copy tool alone does not migrate workspace objects or change the record. For S3 restore into a fresh database the archive tool rewrites the destination. Moving a pinned local installation to S3 requires a separately verified offline database and workspace migration.

Use an endpoint origin with path-style bucket addressing. Omit all five S3 variables for local files. Partial configuration fails validation. Shared mode uses the bucket as the origin. Cached immutable tiles may still be served after an object disappears. Verify migrations directly against storage. The existing image upload policy and pixel limits still apply.

- `assets/<filename>` holds finished images, variants, fonts, screenshots, video outputs, previews and deep-zoom originals. Vizzy streams from storage after authorization and forwards single byte ranges. The application uses one signed PUT per object. Verify upload limits, proxy timeouts and available local disk for large media.
- `tiles/<sourceId>/<z>/<x>/<y>.webp` holds image tiles. The Node worker downloads the source, creates a local MBTiles archive, converts TMS rows to XYZ and uploads eight tiles at a time. It verifies the root before marking the asset ready. Give workers sharing this bucket the same image pool ID. Keep scratch and local image output on the same filesystem for hard links.
- In filesystem mode the gateway opens the worker MBTiles database read-only and converts XYZ to TMS rows. In S3 mode the same routes read individual WebPs. Geographic maps use MAP_TILE_ARCHIVE on each gateway or a MAP_TILE_BASE_URL endpoint.
- Each gateway caches up to 128 MiB of tile data with an allowance per key, merges concurrent requests for one tile and allows 32 active upstream tile requests with 1,536 queued. Each request checks access before serving bytes or a 304. Overload and storage outages return 503 for tile requests. A new gateway starts cold.
- Pending video inputs use `video-inputs/<filename>`. Allow staging, retrieval and cleanup under this prefix. Keep pending inputs until processing finishes. Shared media and OCR jobs can resume on a peer using the same storage identity once a lease expires.
- Local output copies still consume disk. Monitor capacity. Interrupted uploads may leave unreferenced objects. Retain local files and backups until rollback and retention procedures are validated. Custom controller files and file-only Tus uploads remain host-local. With S3, use the same database, object namespace and build on every gateway. Drain old uploads before upgrading. Existing local sessions do not migrate. See [upload recovery](WORKSPACE_MEDIA.md#upload-receipts-and-readiness).
- Allow PUT, GET and DELETE under `upload-parts/`. MongoDB coordinates offsets. The media worker removes expired temporary objects. The gateway completing an upload needs scratch space for the entire file. Drain transfers before backup and count staged bytes separately from long-lived media. Restoring an archive does not extend grants or change their original storage namespace.

## Wall tile delivery

Both canvas and DOM views paint decoded cells as they arrive. The preview and previous complete grid cover gaps. Each new cell replaces the pixels beneath it so transparency is preserved. During consistent panning the browser can request up to two leading tiles at low priority. Changes in zoom or rotation suspend prediction. An idle browser check alone will not exercise this path.

The browser marks speculative reads with **X-Vizzy-Tile: prefetch**. Forward this header through both load balancers. Each gateway admits at most two speculative loads and skips new ones when visible work is queued or only one slot remains. Visible requests can reuse in-flight reads.

Keep all gateways on the same mesh protocol. Follow the [coordinated restart procedure](OPERATIONS.md#gateway-readiness-and-maintenance) when changing protocols. Configure identical S3 endpoint and bucket values. Gateways batch hashed tile availability hints over the mesh every 50 ms. Each gateway tracks up to 4,096 remote hints for up to 60 seconds. Up to eight peer reads can run concurrently with a 100 ms timeout. Peers serve completed cache entries only. Missing, slow or unavailable peers fall back to S3. Simultaneous cold misses on different gateways can still reach storage independently.

Keep the mesh port private on an encrypted network. Tile bytes use signed HTTP requests and responses on that port, separate from the playback WebSocket. Signatures do not encrypt the payload. Keep the peer route off the public load balancers.

## Check a running shared library

Open **Operations → Processing → Shared media storage**. People with processing access can see the identity check and last scan. With `processing.manage`, select **Check library files**. One gateway runs the check for the installation. You can leave the page and return. If the gateway stops reporting progress for 90 seconds, start another check. A replacement starts from the beginning.

The read-only scan checks for missing or empty originals, retained video inputs, pending pooled video inputs, posters, declared variants and ready Deep Zoom tiles. It compares known image and retained input lengths and checks tile size bounds. Older MP4 records can carry the raw length, so the scan only requires nonempty video output where expected. A pending video without output needs a recoverable job and input. Failed videos need a retained input unless explicitly marked source-missing, private and unreferenced. It reports object checks, including repeated references, and up to five example keys. Concurrent edits can affect results. Recheck during a quiet period before recovering missing objects from backup. Re-run the check after restoring a bucket. The quick check also confirms the presence of each media index. Choose **Verify indexed content** for a deeper scan. It reads every indexed original, poster and variant, verifies the index against its stored digest and compares each 1 MiB block against its SDK hash. Expect additional storage traffic. Neither mode repairs files or validates Git history.

After startup, gateway readiness and media, OCR and indexing loops share a library identity check for up to two seconds. A mismatch returns HTTP 503 with status `storage` on `/api/ready` and pauses new claims. Operations reports the failure. Media and index publishers recheck before writing, and tile workers check before publishing previews and tiles. Restore the correct mount or bucket and let the next check run. Continue to keep and verify independent backups.

## Upgrade a legacy disk library to S3

On the first upgrade from main, configure the intended S3 bucket on the gateway **before its first start**. Vizzy runs the transfer as part of normal installation startup. No copy command or migration flag is required. An installation already pinned to local storage or to a different bucket refuses an environment-only switch. That is a separate relocation involving workspace objects and release pins.

1. Rehearse on a copy and use a dedicated, private staging bucket. Back up MongoDB and the original volumes. Stop writers, finish transfers and drain old worker queues. Keep ingress closed.
2. Mount the complete original asset directory at `ASSET_DIR` (default `APP_DATA_DIR/assets`) and the old worker archives at `APP_DATA_DIR/image-tiles`. Start one gateway with access to both. If several can start, give them the same complete volumes. A legacy tile server URL alone cannot supply the archives. Also mount the old `TMP_DIR` (default `APP_DATA_DIR/tmp`) if a failed video job still has its raw input. Keep FFmpeg and FFprobe available on the gateway.
3. Watch the gateway log for `[Upgrade] Shared media`. The coordinator reads the MongoDB library, including hidden screenshots and recoverable deletions. It copies originals, video outputs, posters and recorded variants, and converts complete Deep Zoom archives to individual XYZ WebP tiles. It never scans unrelated files. On main, a successful video transcode normally removed the raw input. Preserve the resulting MP4 even if a new encoding profile is available.
4. The gateway checks image decoding, recorded original sizes where reliable, WOFF2 headers, video stream metadata and packet counts. Older asynchronous video rows can contain the raw input size, so encoded size alone cannot establish corruption. Missing unpinned WebP sizes can be rebuilt from the original or poster. Missing required source files, unavailable archives, missing protected variants and conflicting object bytes stop activation. Restore the indicated material and restart with the same settings. The gateway checks existing objects by SHA-256, creates absent objects conditionally, verifies them by reading them back, and preserves local files. A retry can repeat reads. Budget for upload, verification, and any regeneration during the maintenance window.
5. An unpinned MP4 with a missing, empty or corrupt standard poster gets a new JPEG. Empty or damaged unprotected image variants are rebuilt from the original. For a missing, zero-byte or invalid MP4 with a valid retained input and a matching terminal worker job, Vizzy stages the raw input in S3 and requeues that same job. Processing resumes after startup. Check **Processing** and wait for completion before reopening traffic. An already failed private video with no usable source or slide reference can remain unavailable and require re-upload. Missing protected media still requires repair.
6. Confirm readiness, sample actual image variants, tiles, fonts, video seeking and poster frames, then start the remaining gateways and workers. Keep the backups and original volumes until qualification. Once the destination is recorded, restarting cannot switch it back. For rollback restore matching data, configuration and binaries together.

The optional read-only upgrade report includes `mediaImport` counts. The standalone copy utility is intended for diagnostics and staging. It cannot commit a destination or migrate a V2 workspace.

## Repeatable test

Use a verified [SeaweedFS release](https://github.com/seaweedfs/seaweedfs/releases) with the full weed executable. Tested with 4.58. The tool starts a single master, three volume processes and a filer with S3 on loopback, using temporary storage. Reserve ports 29330, 29333, 29336, 29337, 29801–29803, 29888 and corresponding gRPC ports offset by 10000.

```sh
bun --conditions=production apps/web/tools/seaweed-smoke.ts /path/to/weed
```

For the HTTP and queue tests, first build the Bun web server with `NITRO_PRESET=bun`, then run `bun tooling/scripts/prepare-image-worker.mjs`. Set `VIZZY_TEST_MONGO` to a disposable replica set URI before running the same command. The script creates and drops a unique test database. It tests a remote worker, an authorized public asset, revocation after warming the cache, suffix ranges, migration and reads after stopping a volume holding the sample data.

The HTTP test warms a tile on B, removes its origin copy and verifies A can still serve it. It splits 768 logical requests between two gateways by alternating groups of 12 tiles per simulated screen. It repeats the burst warm, stops B, verifies storage fallback and runs both mixed and warm bursts on A alone. The HTTP test uses 768 keys with two alternating, approximately 125 kB WebP payloads. This is about 96 MB per burst. A 1 Gbit/s link would need roughly 0.77 seconds for the payload alone. Warm gateway caches remove storage reads but still send those bytes to the screens. Test controller traffic, both load balancers, real wall credentials, concurrent video, repeated pans, network contention and cold failover in staging. Loopback results exclude decoding and rendering. Loss of an entire host, master quorum changes and filer metadata failover require separate tests.

Run `bun apps/web/tools/tile-browser.ts` with Playwright Chromium installed or set `CHROMIUM_PATH` to the executable. The fixture delays one tile, checks visible detail and transparent pixels before releasing it, then pans and checks that both predicted tiles are reused without duplicate downloads.

### Local burst test limits

A separate Ubuntu 26.04 WSL run with Bun 1.4.4, Node 26.15 and SeaweedFS 4.57 served all four 768-request HTTP bursts without a reported rejection. Latencies are milliseconds.

| Gateways and cache state      | Median |  p95 | Maximum |
| ----------------------------- | -----: | ---: | ------: |
| Two, 766 cold                 |    972 | 1486 |    2018 |
| Two, warm                     |    290 |  484 |    1087 |
| One after peer loss, 382 cold |    275 |  584 |    1018 |
| One, warm                     |    337 |  493 |     992 |

Exact ranges and full objects survived the loss of a data-bearing volume. This run exercised image tiles on loopback. It cannot establish physical wall capacity or eliminate the Windows transport issue below.

On Windows the SeaweedFS exercise completed 768 logical tile requests per burst with `BUN_CONFIG_MAX_HTTP_REQUESTS=128` on the load generator. Uncapped runs were intermittent. One diagnostic run recorded 112 connection refusals out of 768 immediately after losing a gateway. The surviving process stayed up. The failure occurred before HTTP, so the tile cache counters alone cannot explain it.

By default the test issues raw requests and reports failures without retrying. Set `VIZZY_WARM_BURSTS=5` for five more warm rounds on the survivor. Set `VIZZY_TILE_RETRY=1` to use the foreground client's one jittered retry on transport failure within the original deadline. Initial failures are reported separately. The retry run completed all rounds locally without an initial refusal. Unit tests cover recovery, cancellation, denial and persistent failure. Reproduce that step with separate load generators and real load balancers before choosing production concurrency limits. The capped run does not establish capacity for 768 simultaneous connections.

## Restoring a programmable project in a disposable fixture

Set `VIZZY_TEST_MONGO` to a disposable replica set, then run from the checkout root with a verified SeaweedFS 4.58 binary and Git installed.

```sh
bun --no-env-file --conditions=production apps/web/tools/seaweed-smoke.ts /path/to/weed --archive-only
```

The Linux workspace CI job runs this check with the checksum-pinned SeaweedFS 4.58 binary. This starts a local master, filer and three volumes, creates separate source and destination databases and buckets, and checks a named branch and its Git history, a release pointer, stored media manifest, original bytes, one tile and a wall partition. It checks an invalid digest, a mismatched configuration key and attempts to restore over existing data. The release record and media sample are fixture data. Rehearse actual Gallery playback and pending schedules on an isolated restored installation before relying on the procedure in production.

## Worker checks and pending tiles

Preflight reads the shared library marker without creating it. Image and capture workers check installation readiness, destination and library identity before claiming work. If a worker reports a mismatch, verify its bucket or mount against Studio. Activate the gateway first when adopting an older local installation. The agent copies ASSET_DIR into worker.env on configuration and activation. Use a path mounted inside both containers.

Use the same IMAGE_DEEP_ZOOM_NODE_ID on a gateway and its tile worker. On installations with multiple tile pools, set IMAGE_DEEP_ZOOM_POOL_IDS on every gateway to a comma-separated list of the other supported pool IDs. These declarations do not start workers. Verify each has an active worker and the correct volume. Startup rejects pending work for undeclared pools.

## Checking the local library

Back up the entire asset directory including the hidden .vizzy-pool file and .video-inputs directory. Keep image-tiles with the backup. Preflight checks referenced local files, including originals and variants. The gateway records the local pool ID after checking the mounted library. On subsequent starts a different or missing pool ID stops startup. Restore the correct mount before restarting. Do not create a new marker to bypass this check.

Initial local migration probes MP4 streams with FFprobe and regenerates missing or damaged standard posters and WebP variants with FFmpeg and Sharp. Read-only preflight exercises the same conversions without saving the results. Restore protected media from backup. Ordinary restarts check file availability and pool identity without decoding the entire library again.

When upgrading a local database that predates the stored pool ID, keep .vizzy-pool with its assets. If the marker is absent, Vizzy can recover a single local pool ID from pending media jobs after checking their inputs. Conflicting identities, missing job inputs and jobs assigned to another bucket require operator review. Restore matching files and jobs together. Tile pools are handled separately.

A database with a pinned destination must retain its vizzyInstallation record. If it is missing, restore the matching database snapshot before starting Vizzy.

## Offline application archive

Use a trusted, access-restricted backup host with Bun and this checkout. Stop all gateways, workers and other writers, including maintenance jobs. Confirm the source DB name and bucket, set SERVER_DATABASE_URL and the server-only S3 variables in the process environment, and allow bucket listing and reads. The flag below records operator confirmation. It does not stop writers.

```sh
export VIZZY_WRITERS_STOPPED=yes
bun --no-env-file apps/web/tools/storage-archive.ts backup /secure/vizzy-copy
```

Keep the printed SHA-256 digest separately from the archive. Protect both the directory and its transport. The archive contains the application database, including potentially sensitive records, and the current objects of the dedicated bucket. It does not include deployment secrets such as SERVER_CONFIG_ENCRYPTION_KEY. Escrow these separately. Keep the source offline until successful completion. A failed export lacks a trusted final digest. Retry into a new directory.

For recovery, use **an empty database and empty bucket**. Supply the destination SERVER_DATABASE_URL, S3 values and the original SERVER_CONFIG_ENCRYPTION_KEY. Give the recovery account permission to create collections, indexes and objects. Keep writers stopped.

```sh
bun --no-env-file apps/web/tools/storage-archive.ts restore /secure/vizzy-copy "$EXPECTED_DIGEST"
```

New archives use manifest format 2 and record the source storage identity and installation version. Backup refuses a different source bucket and checks the BSON snapshot against the archived originals, retained video inputs, posters, variants, tile levels, Git objects and release dependencies. A checksum alone cannot detect a missing source object. Restore still reads format 1 archives and checks the references present in their snapshots. It cannot establish the original source bucket independently for an older archive.

New backups reject any audit expiry index. During restore Vizzy skips the exact retired `audits_expireAt_ttl` from older archives. An altered or custom audit expiry rule stops the restore before writes.

New backups require installation state. Version 7 archives require the matching library marker. Backup and restore check recorded original and retained input lengths, tile size bounds and required files using the Operations inventory rules. A pending video can lack its encoded output only with a corresponding job and readable input. Failed videos can retain their originals for retry. Only an explicitly unavailable, private, unreferenced failed video can lack both source and output. An image still being processed must have its original. Both operations also perform the indexed content check described above, before accepting a backup or writing to a restore target. Same-length damage in files without an existing digest, including tiles and unindexed uploads, can still escape detection. Restore clears the previous scan result. Restore verifies the manifest and payloads before writes, re-reads each restored object, and checks collection counts. The encrypted storage.s3 record, if present, is re-encrypted with destination settings. Restore reassigns shared video, image and OCR jobs to the destination bucket pool, including completed jobs needed for reprocessing. Interrupted jobs return to the queue without consuming an attempt. During restore, declare any pools to preserve in `IMAGE_DEEP_ZOOM_POOL_IDS`. Set `IMAGE_DEEP_ZOOM_NODE_ID` to receive all other pending tile work. Without a destination for each pending tile job, restore stops before writing data. Drain pending machine-local jobs before backup. Other encrypted configuration entries must decrypt with the original key. A failure after writes can leave partial data. Start over with fresh empty targets. Before directing traffic there, provision isolated gateways, inspect restored schedules, external feed grants and pending tasks, and verify representative releases, Git refs, media and wall checkpoints. Reconcile external side effects separately.

This is a logical offline backup of ordinary application collections and current object bytes. It does not preserve S3 versions, object metadata, bucket policies, database users, custom host files, in-progress local uploads or SeaweedFS internals. Views, capped collections, time-series collections and text indexes require separate procedures. The database snapshot must fit the available MongoDB snapshot window. Storage is checked against a second listing. There is no distributed point-in-time transaction spanning S3 and MongoDB.

## Restart a disposable installation

Run from an isolated Linux checkout with the [workspace acceptance prerequisites](WORKSPACE_STAGING.md) and SeaweedFS 4.58 with `weed mini` on PATH. Use the local replica set URI for your disposable test host.

```sh
VIZZY_TEST_MONGO='mongodb://127.0.0.1:37018/?directConnection=true' bash tooling/testing/workspace-acceptance.sh --restore
```

The script builds Vizzy, starts temporary loopback SeaweedFS with two buckets and seeds a random database. It publishes and rolls back a release through two gateways. Both gateways exit before the script marks one scheduled task overdue and makes the fixture visible to the test Gallery. The archive digest is passed to the offline restore into another random database, an empty bucket and a fresh application directory. The script starts two new gateways without reseeding and requires checkpoint advancement, readable pinned source, a Gallery launch of the original commit, rendered slide content and its embedded controller. It removes the test databases and temporary storage on exit.

The harness sends two authenticated requests inside the user activity throttle window. After both gateway processes have exited, it checks that MongoDB has the final update before taking the backup. It allows ten seconds per pair and fails the rehearsal on a forced exit or a nonzero status. In the local rehearsal both gateways exited in two seconds before backup and the restored pair exited in one second. Long transcodes and live traffic require their own shutdown budget.

Use an exclusive checkout because the UI seed replaces local harness manifests. Reserve ports 29482–29487 and the SeaweedFS companion ports. This checks application recovery with the original keys, binaries and local replica set available. It does not exercise key loss, failure of the entire host, replicated volume recovery or a production-size archive.
