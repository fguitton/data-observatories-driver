# Install, upgrade or recover Vizzy

Choose the procedure that matches your installation.

| Starting point                                           | Go to                                                                         |
| -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| I want to try Studio on my computer                      | [Local development with Compose](DEVELOPMENT.md)                              |
| I have a new Ubuntu host and a released DEB              | [First installation](#first-installation)                                     |
| I already run Vizzy and am moving to programmable Studio | [First upgrade to programmable Studio](#first-upgrade-to-programmable-studio) |
| I already use the agent and need a compatible update     | [Routine update](#routine-update)                                             |
| An update failed                                         | [Recovery](#recovery)                                                         |
| I maintain release packages                              | [Build and sign releases](DEBIAN.md#release-setup)                            |

**Use [RC5.2](STUDIO_RC.md#rc5-decision-and-candidate-history) for staging.** Earlier RC5 builds have known shutdown or slide-copy issues. Its tag does not publish an APT package. For a staging rehearsal, obtain a reviewed build and matching image digests from your release maintainer. Do not assume that installing the latest public package selects this candidate.

## First installation

### Gather the deployment details

Use Ubuntu 26.04 LTS on amd64 with systemd and cgroup v2. Reserve the `vizzy` service account and its home for the package. Each node runs Studio, an image worker and a supervisor that starts isolated guests on demand. Provision MongoDB and any shared object storage separately.

| Detail          | What to prepare                                                                                                                                                                                    |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host            | Stable private IPv4 address and interface for each node. Use `ip -brief -4 address` to identify the interface.                                                                                     |
| Browser address | One HTTPS origin for users, Gallery and devices. Route HTTP and WebSockets through the load balancers to port 3000. Sticky sessions are unnecessary.                                               |
| Peer network    | Bidirectional TCP 43100 between gateways on a private encrypted network. Each gateway advertises its host address.                                                                                 |
| Database        | MongoDB replica set with a dedicated application database. Use the same database on every node.                                                                                                    |
| Shared values   | The same authentication, configuration encryption and cluster secrets on all nodes. Retain the encryption key securely for recovery.                                                               |
| Media           | For one host, a persistent local volume is supported. For multiple hosts, arrange a shared bucket and a common image worker pool ID. See [SeaweedFS setup](SHARED_STORAGE.md#enable-shared-media). |
| Release         | Verified DEB, package checksum, signing key fingerprint, matching Studio, worker and runtime images, and access to their registry.                                                                 |

### Install the package

Replace the example filename and interface with your own. Compare the checksum and key fingerprint with the values supplied through your trusted release channel. Stop if either differs.

```sh
package=./vizzy_1.2.3_amd64.deb
sha256sum "$package"
dpkg-deb --fsys-tarfile "$package" | tar -xO ./usr/share/keyrings/vizzy.gpg | gpg --show-keys --fingerprint
```

After verification, install the package and choose **one** setup method.

```sh
sudo apt install "$package"
```

**Interactive setup for shared storage** prompts for application settings, worker pool ID and any missing storage settings.

```sh
sudo vizzy setup --interface ens192
```

**File-based setup** works for local or shared storage. Supply a protected file with one literal `KEY=value` per line, without shell quotes. Include `SERVER_DATABASE_URL`, `SERVER_AUTH_SECRET`, `SERVER_CONFIG_ENCRYPTION_KEY`, `VIZZY_CLUSTER_SECRET` and `VITE_BASE_URL`. On a fresh local-only deployment omit all S3 fields. For a shared deployment add the [storage settings](SHARED_STORAGE.md#agent-deployments) and `IMAGE_DEEP_ZOOM_NODE_ID`. The file must be readable by the account performing the shell redirection.

```sh
sudo vizzy setup --interface ens192 --stdin < /secure/vizzy.env
```

Setup starts the services. On a multihomed host choose `--address` with the host IP instead of `--interface`. For the first shared node, run `sudo vizzy storage-import` once if the encrypted storage record does not exist. Other nodes can then use that record. Keep the same worker pool ID across the shared bucket. Keep node identities unique.

### Verify each node

```sh
sudo vizzy status
sudo vizzy doctor
```

Expect Studio, the image worker and supervisor to be active and a fresh guest to respond. If checks fail, leave the node out of rotation. Use `sudo vizzy logs` to inspect service startup. If setup already wrote configuration, correct it and run `sudo vizzy activate` to retry.

On a fresh database, open the public URL at `/bootstrap`. Keep `sudo vizzy logs` open in a second terminal, request the setup code and enter the code from Studio in the wizard. Complete the first administrator account and keep the code out of shared logs and tickets. On an existing installation, an unexpected setup screen is a reason to stop and check the database selection. Under **Operations → Capacity → Gateways and tile delivery**, compare the list with your node inventory. Check [roles and device assignments](PERMISSIONS.md) before allowing users onto the installation.

## First upgrade to programmable Studio

**Changes after RC1.** Inventory users who manage signage and also publish. Give them **Trusted** publishing access where required. Existing staff roles retain both permissions. Check that Gallery covers and media resolve from the published slides. Move any independent public downloads to explicitly public media. Purge previously cached public asset responses from managed caches during cutover. Previously downloaded files and fresh browser caches cannot be recalled. Rolling back to RC1 restores the broader permissions.

Run the [role migration rehearsal](ROLES.md#rehearse-an-upgrade) and verify the expected account count and zero unexplained changes.

**Schedule downtime.** Follow the [migration rehearsal](STUDIO_RC.md#migration-rehearsal) before changing the running installation. This procedure also applies to sites moving from a manually managed service to the agent.

1. Inventory the previous package or service, storage, what each display shows, external demos, active schedules and Git refs. Stop if any application depends on the port-based Serve gateway. Arrange and verify its migration first.
2. Freeze writes and stop all old processes, including workers and schedulers. Preserve the original keys and take matching database and media backups. Verify a restore into empty isolated targets. [Backup coverage and exclusions](SHARED_STORAGE.md#offline-application-archive) explain what to save separately.
3. Rehearse the [automatic upgrade](#automatic-upgrade-on-replacement) on the isolated restore. Use the [offline tool](#offline-upgrade) to inventory changes before cutover.
4. Follow the [cutover checklist](STUDIO_RC.md#upgrade). Use setup once on new hosts or activation on previously configured hosts. Check one node before adding the rest. An active service can collect external inputs even with no viewers.
5. Complete the [acceptance checks](#before-reopening-traffic) and record the chosen release, sign-off and recovery point.

### Automatic upgrade on replacement

No upgrade arguments are required. Keep the existing database name, storage, keys, public URL and volumes. For a manually managed container, use the usual `podman run --replace` deployment command with the pinned new image. For a managed installation use `sudo vizzy activate`. The gateway starts the check on its first request. Poll `/api/ready` directly on the new node while ingress is still closed. Allow it time to finish. Bring up additional nodes after the first has passed the acceptance checks.

**First upgrade from main requires a maintenance window.** Replacing a single container does not stop old gateways on other machines. Old images cannot observe the V2 maintenance hold. Stop every old writer, including independent image workers. Wait for cluster memberships to expire. Verify the backup and rehearse first. Use the same object store identity and a complete configuration restore. Never adopt an unexpected setup screen as a new installation.

One gateway claims the upgrade in MongoDB and takes the editing hold. Other candidates wait. The owner renews a 30-second lease and records its phase. After interruption another start can resume the owned migration once its lease expires. Already completed data steps are safe to repeat. A current installation skips rewriting data and checks compatibility, configuration, stored Git history and release bundles. The image worker waits for the database marker. A gateway cannot publish a release until the installation is ready.

Inspect the application database from an authorised shell if startup takes longer than expected.

```js
db.vizzyInstallation.findOne(
    { _id: 'studio' },
    { version: 1, target: 1, phase: 1, updatedAt: 1, until: 1, mutated: 1 }
);
```

Expect `checking`, `applying`, `verifying`, then `ready` at version 7. A blocked upgrade or repeated HTTP 503 requires checking the gateway log. Keep ingress closed and correct the reported data, storage or configuration problem before restarting. Leave the coordinator's editing hold and version markers intact. A current marker alone cannot certify a restored database. Preflight and startup check layouts even on unbound walls. Older walls may have no session data. When present, room transitions and their history must be readable version 1 records. Restore malformed records from backup or run a compatible gateway for a newer version. Do not reset the version fields. Check HTTP readiness, the image worker and the actual presentation. An unavailable Git pack or pinned program bundle, an invalid recovery key ring, a wall layout mismatch or an unsupported schema can prevent startup.

**What a restart checks.** The gateway rechecks the visual history, slide contents and code branches even when the installation is already marked ready. Allow time to read the library's code objects and scan stored presentations on each starting gateway. A missing parent, a cycle or a parent from another project or format blocks startup. Restore the affected project and its history together. For Git errors, restore all branch heads, packs, file objects and pinned bundles from the same backup. Include unpublished experiments and uncommitted working files. A clean branch must match every path and blob in its Git commit. A dirty branch can differ, but its files must still exist. Restore missing release assets and chunks from the same snapshot. Never mark a clean branch dirty to bypass verification.

The first upgrade accepts legacy records without version markers and applies the repository migrations. Afterward, a missing repository, project workspace or account permissions marker indicates an incomplete restore. Do not fix this by stamping the version manually. Restore a consistent backup or rehearse a full upgrade on a copy. Saved slides can retain the historical content format without a slide schema marker. A malformed layer or an editable background still awaiting conversion or review blocks readiness. Check the commit and slide IDs in the gateway log before reopening traffic.

**Audit retention.** Preflight checks the audit indexes without changing them. After a successful preflight the upgrade removes the historical `audits_expireAt_ttl` before copying media. Startup also checks already upgraded installations. If that exact index returns, stop the gateways and run the coordinated upgrade below. A custom expiry rule or a modified legacy index requires operator review. Preserve a backup and resolve the policy before retrying. Records that expired before retirement can only be recovered from an earlier copy.

**Format reviews and configuration.** These checks apply to installation schema 7, including restarts. If present, a format review must use schema 1 and list distinct format IDs from this project. Archived formats are valid. An acknowledgement requires both the reviewer and its timestamp. Restore the project record if these fields are inconsistent. Ordinary legacy settings can lack a version counter and start at 1 on the next edit. Existing counters must be positive safe integers with room to increment. A missing feed catalogue means no external feeds. Stored `workspace-inputs.catalog` entries must have distinct names and valid secure WebSocket URLs, with at most four entries. Project grants store a binding digest or `false` for a revoked grant. Correct invalid records before restarting. The gateway reports the key without logging its value.

**Existing disk media.** For an upgrade directly to S3, configure the bucket and mount the old asset and tile volumes before the first V2 start. Follow the [automatic transfer checklist](SHARED_STORAGE.md#upgrade-a-legacy-disk-library-to-s3). Keep the old writers stopped. Allow time for the gateway to copy and verify the library. Already pinned installations retain their existing destination. A completed installation at version 1 or 2 must have its original `storage.destination` entry, including local installations. Restore the matching configuration if it is missing. Neither a normal restart nor a forced upgrade can infer the old destination. For a local installation, mount the old worker’s `image-tiles` directory on every gateway even if the previous deployment used `IMAGE_MARTIN_URL`.

**Sign-in defaults.** Stored lists are preserved, including an explicit empty list. If a versioned installation is missing `auth.allowedDomains`, restore its original record from backup. Forced maintenance also refuses to replace a missing policy. For an unversioned installation with users and no policy, a configured `VITE_BASE_URL` whose hostname is `imperial.ac.uk` or a subdomain initializes the list to `imperial.ac.uk`. The email domain must match exactly. A fresh installation, an unset URL or another hostname defaults to invite-only. Check the URL before first start, particularly on staging hosts. Existing accounts retain access under their normal checks. Administrators can change the policy under **Operations → Settings → Sign-in**. No registration argument belongs on the container command.

A fresh installation with an empty list still lets the first administrator complete setup on any domain. Verify SMTP and finish signing in with that same address. A restart between those steps preserves the claim. For an established installation, verify at least one administrator has a valid email address and can sign in. Permanent suspensions and temporary suspensions still in effect make that account unavailable. Expired suspensions are accepted. Startup never clears a suspension or promotes a replacement administrator. If a completed setup has no administrator and no valid verified claim, restore the original administrator and bootstrap configuration together. Clearing the registration policy will not repair an incomplete restore.

Check **Operations → Capacity** for the latest sign-in email result on the gateway that served the request. A send failure returns HTTP 503. A throttled send returns 429. The indicator records an SMTP handoff, which cannot confirm delivery to the inbox. Without a usable client address the gateway shares a rate limit across affected requests. Set `TRUST_FORWARDED_HEADERS=true` only behind a trusted proxy that overwrites incoming client-address headers and blocks direct access. The gateway uses the last forwarded address. Verify that it identifies the client in your load balancer setup.

**Upgrading an earlier V2 installation.** Stop the old services and upgrade the agent and both images together. The version 7 agent accepts forward upgrades from installation versions 1 through 6. Version 7 records the intended storage destination before the first migration write. An older gateway cannot safely resume that transfer. Version 6 separates duplicate drafts before enforcing uniqueness. Version 5 introduced indexed Git packs that older servers cannot read. Version 3 added permanent project version numbers and saved program settings. Version 4 gives previously unpaired snapshots a history entry and asks project owners to review imported formats in Versions. A historical entry records only its actual format and any verified release pin. Missing source is never inferred from dates. A previous release keeps its number. For an unpublished historical snapshot, start an experiment, choose source or explicitly select no code and save a new version before publishing. Earlier images cannot safely write this history. To go back across that boundary, restore the pre-upgrade database, volumes or bucket, matching configuration, agent and image pair together. Never point the old binaries at the upgraded database.

**Rollback boundary.** The agent checks the installation version labels on both images. It allows automatic fallback and explicit image rollback only for a ready, compatible database and matching labelled images. It extends the startup wait during a live upgrade. If it cannot establish compatibility, it leaves the failed services stopped. Resume the candidate or restore a matching backup before using the old binaries. A failed fallback also triggers a stop. If cleanup fails, keep traffic closed and verify that all affected units have stopped before retrying. Inspect the journal for both attempts. Direct Podman starts bypass the agent. Older binaries cannot protect themselves against a newer database. See [recovery](#recovery).

### Offline upgrade

Use the optional diagnostic tool for inventory, an isolated rehearsal or an operator-reviewed repair. It requires a checkout of the exact release with dependencies installed, a replica set and the intended gateway environment. Set `SERVER_DATABASE_URL` securely with an explicit database name. Run from the repository root. The first command only reads. Review the inventory and account comparison before applying. Substitute the actual database name for NAME.

```sh
bun --no-env-file --conditions=production apps/web/tools/upgrade.ts
bun --no-env-file --conditions=production apps/web/tools/upgrade.ts --apply --offline --database NAME
```

**Check shared media after upgrade or restore.** In [Operations → Processing](SHARED_STORAGE.md#check-a-running-shared-library), verify the library identity and select **Check library files**. Use **Verify indexed content** to check for same-size changes to indexed files. Investigate inconsistencies before accepting traffic. A green identity check alone cannot establish that replication has completed.

**Partial history or damaged processing records.** A ready installation refuses restored immutable snapshots without version links. Stop writers, back up the installation and use the coordinated upgrade above to pair historical snapshots. Review Versions before reopening editing. An invalid media failure code, timestamp or job reference also blocks startup. Restore the affected record from a verified backup. The upgrade preserves valid failures and never guesses a replacement for malformed current data.

**Reclaim unused Git packs.** Add `--reclaim-git` to the first command for an inventory. Review the estimated object count and bytes. Only use the second command with that option when you have a verified independent backup, every writer is stopped and no other database or restore uses the same storage namespace. Deletion is irreversible. The installation coordinator verifies retained source history and the storage destination before reclaiming. It checks its lease for each removal.

Only Git packs and indexes with allocation records older than seven days qualify. Active and archived refs, shared segments, dirty files and release objects stay protected. Earlier untracked objects, media, arbitrary source files and projects with no remaining heads are left alone. A crash can leave a receipt for an already removed object. Repeating the operation clears it. Normal startup and automatic upgrades leave reclamation off.

For an exceptional site policy, the offline command accepts `--registration DOMAIN[,DOMAIN]` or `--registration invite-only` to initialize a missing setting before a gateway starts. It cannot overwrite a stored choice. Use the same options on the dry run and apply.

Run with the intended gateway environment, including the original `SERVER_AUTH_SECRET`, `SERVER_CONFIG_ENCRYPTION_KEY` and resolved storage variables. The commands disable automatic environment file loading. Supply these settings through the same protected environment as the gateway. Preflight reads the encrypted settings, checks mail configuration, validates platform limits and compares storage identities without creating or rotating anything. Review `configuration.unverified` and `configuration.warnings`. Apply refuses unverified encrypted settings. A missing destination marker on a legacy installation requires confirming the backup inventory and original media paths. Test a known object, range request, tile, worker pool and SMTP delivery separately. Workspace checks read Git packs and release bundles from the configured store. SMTP delivery and the live worker are checked separately.

The offline flag confirms you stopped gateways, schedulers, Git, workers and external writers. Membership expiry alone cannot prove this. Resolve every refusal, including incomplete wall references, unsupported versions, remaining port routes and release ordering. Review any live bindings that will clear. Compare release counts against site records because expired publication audits cannot be reconstructed. Check disabled and archived projects too.

Check the following before applying the upgrade.

- **Configuration.** The plan runs the gateway parser. Check the HTTP and cluster ports, map timeouts, mail field types and worker settings for enabled Deep Zoom uploads. Standalone cluster port 0 selects a free port. The agent sets the advertised address and requires its own cluster secret. Use a stable Deep Zoom node ID. Optional executable paths must be absolute when supplied. Verify the actual worker separately. Never copy a sample secret over an existing installation.
- **Audit events.** Include the original indexes in the backup. Review `retireAuditExpiry`. The upgrade preserves the events, upgrades older timestamps and audit schema markers to v2, and removes the known `audits_expireAt_ttl` index during offline apply. Any custom expiry policy needs review. MongoDB can still expire eligible events while application processes are stopped. Protect the backup before starting this procedure.
- **Formats and slides.** A missing historical format ID denotes Main. Preflight checks that the project has that format, checks stage pointers and preserves explicit non-main IDs. Resolve missing formats, invalid dimensions or inconsistent pointers on a restored copy. Reopen the draft after upgrade, save it once, and confirm the expected format and published version. The plan checks projected slides against the same schemas as Studio. For a retired graph placeholder, preserve the original slide and identify the reported commit, slide and layer. Review a repaired copy with the owner before replacing any content. Do not delete every matching layer automatically.
- **Early code projects.** Review workspace warnings. On first open a recognised version 1 `vizzy.json` containing SDK and schedules can be imported. Settings and file removal commit together. An interrupted attempt can be retried. Conflicting settings, newer fields and invalid files remain available for review. Compare the file with Studio, preserve any library links, services and task settings, and remove the file only after reconciliation. Never activate a service merely because it appeared in an old file.

- **Version history.** Back up `versionSequences`, `publications` and `workspaceMergeReviews` with `versions`, `commits`, workspace data and the rest of MongoDB. Startup assigns project numbers to earlier paired versions and retains their per-format labels. A missing or stale counter on numbered history blocks startup. Restore a consistent backup before retrying. Do not reset counters. The publication log records each format separately. Restore it with the corresponding project pointers, release numbers, media and build objects. Upgrade checks the chain of changes against the current pointers. For legacy projects with no log it records only the known current release with no invented date or publisher. A circular version history or a missing permanent number needs investigation before retrying. Older versions with no recorded settings keep that status.
- **Installation.** Compare `installation` with the expected backup. A future or malformed marker, an active coordinator or an unrelated editing hold blocks preflight. Wait for the owner to finish. A matching expired lease reports `resume`. A previously blocked attempt can retry once its cause is resolved. Startup also checks live references, release counters and schema markers on databases already marked ready.
- **Pending jobs.** Drain workers on the old host where possible. Check `legacyJobs` before replacing it. With local storage, mount the original asset and temporary directories and allow space for a second copy of each pending video. The upgrade checks the asset and input, preserves the original, stages verified raw video under `.video-inputs` and transfers eligible queued or expired work to the storage pool. Check that all workers see the same storage identity. Active jobs, missing or conflicting files and unsafe paths need repair or draining on the old worker. Finish this before switching to object storage. Retain the tile worker's `IMAGE_DEEP_ZOOM_NODE_ID` and volume until its queue is empty. Verify a sample of existing tile archives before retiring the old tile service.
- **Media.** `legacyMediaFailures` counts old failure flags and failed Deep Zoom records, including flags on successful retries. Apply converts them before traffic resumes. A tiled failure retains its dimensions and records its classified failure separately. A missing job yields an unknown reason. Asset schema 2 replaces the legacy flags with structured media failures. Deep Zoom metadata remains at nested schema 1. Unknown nested schemas stop the upgrade before conversion. Inspect the individual asset and recover the matching data or use a compatible release. Verify the count returns to zero and repeat the plan after first startup. The startup fallback uses the same idempotent converter.
- **History and playback.** Repair invalid main pointers, duplicate format IDs, cycles and missing or cross-project parents on a working restore before retrying. Review `historyWarnings` for legacy links through a mutable head or autosave. Rehearse the recovery on a separate copy. Check `signage.warnings` for partially playable or disabled loops. A scheduled loop with no playable entries or no available target requires repair or explicit operator acceptance with `--acknowledge-signage`. This flag preserves the loop and cannot make missing content playable.
- **Signage.** Back up index definitions as well as documents. On main, `retireSignageIndex: true` means the old unique target index is present. Investigate any unexpected definition or schedule overlap. With writers stopped and the editing hold in place, apply removes the recognised index before rewriting targets. Schema 2 copies live entries into the draft and preserves the planner revision. Schema 3 converts existing wall assignments to all-day schedules. Check disabled and deleted loops too. A retry can resume after the index has gone.
- **Existing visual drafts.** Review `recoverDrafts` and `renameExperiments` before applying. An unnamed experiment inherits its own copy of main’s settings and `stage-<key>` becomes `legacy-<key>`. Existing local clones should run `git fetch --prune` then select the new upstream. The stage pointer identifies main. For duplicates on a named experiment the most recently updated draft stays on that experiment. Each extra draft becomes a separate `legacy-<head ID>` experiment with a copy of the source code and settings at upgrade time. An unassigned draft receives a copy from main. This does not establish the historical source revision. It keeps its ID, parent, contents and editor checkpoints. The conversion records a version 1 mapping on the workspace head. Each pair is written in one transaction, so replay skips completed drafts. Resolve missing stages and conflicting names before retrying. Recovered copies from archived experiments and those exceeding the active experiment limit start archived. After upgrade, open and save one recovered draft and verify the main head did not move.
- **Publications.** Review every entry in `legacyPublications`. An immutable main snapshot can remain live without a paired version. The listed source comes only from its existing release pin. A null value means there is no recorded pin. To publish changes, save a new version and review it. Never infer an old source from the current Git branch. Verify the recorded source and artifact are readable in the restored object store.
- **Published working copies.** Review `freezePublications` with the owner. For an eligible visual head, the upgrade captures the slides stored at cutover in one immutable snapshot. It updates the publication and applicable Gallery and signage bindings together. The working copy keeps its identifier and gains the snapshot as its parent. Check that saved slides match the backup and later edits leave playback unchanged. Edits made since the original publication cannot be reconstructed from a mutable pointer alone.
- **Refusals.** Stop for autosaves, ambiguous source pins or version links, invalid slides or missing records. Recover the matching records from backup before trying again. Do not pair an old presentation with the current Git branch.
- **Rollback.** Restore the original indexes, including `enabled_target_wall_unique` and `audits_expireAt_ttl` when originally present, with the matching database and objects. Compare index specifications and saved content to the pre-upgrade backup. Start the previous build against the restored data only.

The command migrates repository records, numbers known releases, migrates account roles and upgrades wall bindings. Project schema 3 adds workspace version 1. Paired versions use schema 2. Commit schema stays at 3 and new slide content carries `content.slideSchema: 2`. The standard apply now converts unambiguous built-in backgrounds on unpinned working copies. Older scripts may still pass `--compact-backgrounds`. Inspect `backgrounds` before applying. Each item lists its commit, slide IDs and proposed action. The plan reports any affected checkpoints, undo history and canvas index. A rewritten draft gets a new revision and loses its old undo history, index and the affected slides’ checkpoints. Keep a complete backup.

Hidden or multiple backgrounds, an existing screen program or settings that would be clamped require review on a working copy. Resolve them on a copy with the owner before retrying. For example, retain the original seed in the backup and explicitly choose an accepted seed if a conversion would change it. Saved slide content stays immutable. Its compatibility view converts the old layer when read. Review any reported exceptions on those versions before projection. Protected counts may remain nonzero. Confirm the animation style, colours, seed and speed in Studio and on a test display.

The steps are resumable, without a single transaction covering the installation. On interruption keep all writers stopped. A crashed coordinator can resume after its lease expires. For a hold left by an older offline tool, verify its owner is gone and use the original maintenance procedure to release only that hold. Re-run preflight before retrying. Verify that `retireSignageIndex` and `retireAuditExpiry` are false and there are zero pending working copies, schemas, accounts, releases and bindings before starting one node. If recovery fails, restore the complete pre-upgrade database, objects, original keys and previous build together into empty targets before restarting. Never point the old binary at the upgraded data.

## Gateway readiness and maintenance

The image does not ship FFmpeg or Chromium. Each container downloads them at start into the data volume, so a gateway needs outbound HTTPS to github.com and the Playwright download host on its first start and after an upgrade that changes either version. FFmpeg is pinned by checksum and installed before Studio starts, because the upgrade migration checks videos with FFprobe. Chromium downloads in the background. Until each is in place, videos wait in the queue and stills and slide previews are unavailable. A failed download is logged and retried on the next start. Existing `MARTIN_BASE_URL` and `MARTIN_TILE_TIMEOUT_MS` remain supported for vector tiles. A nonblank `MAP_TILE_BASE_URL` or `MAP_TILE_TIMEOUT_MS` overrides the matching legacy value. An archive takes precedence. Remove both URLs and the archive to disable maps. The timeout defaults to 8000 ms and must be a positive integer. The outbound connectivity diagnostic defaults to off. To enable it, set `BOOT_NETWORK_CHECK_ENABLED=true` and choose a reachable `BOOT_NETWORK_CHECK_HOST`.

The agent requires HTTP 200 from `/api/ready` on port 3000. It also checks the peer listener, worker and configured supervisor. Remove the gateway from traffic before draining it. Send SIGUSR2 to the running Studio container and confirm readiness changes to HTTP 503. Allow in-flight work to finish before stopping the container. Quadlet allows 60 seconds for container shutdown and 90 seconds for the systemd stop operation. Check for the gateway shutdown completion message.

For incompatible cluster protocols, schedule a maintenance window. Drain and stop all old gateways, wait for their discovery records to expire, then activate the matching set. Confirm readiness and membership before restoring traffic. Apply the same rule during rollback. An incompatible peer keeps readiness at HTTP 503.

## Routine update

Use this path only when the release notes explicitly allow compatible updates. Drain one node at a time. Check the proposed version against the approved release before installing it.

```sh
sudo apt update
apt-cache policy vizzy
sudo apt install --only-upgrade vizzy
sudo vizzy activate
sudo vizzy status
sudo vizzy doctor
```

APT updates the installed package. Activation switches the running services to its pinned images. Verify the node before returning it to rotation and continuing on the next node.

### Release numbers (decision 92)

Restore **releaseSequences** from the same backup as the commits, projects and audits. Run upgrade preflight with writers stopped, even on a database already at the current schema. It checks numbered snapshots including withdrawn releases whose audit entries have expired. Each format needs distinct positive integer release numbers and a counter at least as high as its largest number. A higher counter preserves numbers that have already been issued. An unnumbered format needs no counter yet.

If preflight reports missing, invalid or stale counters or duplicate numbers, keep writers stopped. Verify that the backup is complete and restore the matching collections into an empty target before retrying. Do not reset counters to the number of visible releases or renumber existing snapshots. If both the history and counter are missing, preflight cannot reconstruct them. Check the backup inventory separately.

Release numbers are stored per format and given at publish, in the same transaction as the publish. Releases published before that change have none until the one-off backfill numbers them in the order they were first published (from the audit log, else the version's save time). A release is a version that is published now or has a publish record; a sealed artifact alone does not count. It is a dry run unless `--apply` is supplied, and repeating it changes nothing. Each format is numbered in one transaction with its counter, so a publish or a second backfill running meanwhile never shares a number or leaves a gap.

A format is **refused** and left unchanged when a version still without a number was first published before one that already has a number (for example an old release published again after the upgrade). Numbering it would put releases out of publish order, and renumbering would change release names people already see. The run lists refused formats; decide for each whether to accept the order or renumber it by hand.

```sh
bun build apps/web/tools/number-releases.ts --target=node --outfile=apps/web/.output/number-releases.mjs
SERVER_DATABASE_URL=... node apps/web/.output/number-releases.mjs
SERVER_DATABASE_URL=... node apps/web/.output/number-releases.mjs --apply
```

## Before reopening traffic

- Sign in with an ordinary project account. Open an existing slide, verify its assets and check the expected Studio controls.
- Launch a known release from Gallery. Verify the display, controller, slide navigation and a representative video or tiled image.
- Confirm a programmed screen and controller use the intended release. Check one scheduled service and its active source. Reconnect through each load balancer.
- Compare the cluster inventory and worker queues with the pre-upgrade record. Confirm that live editors can reconnect. Record exceptions and the operator who accepted them.

## Recovery

| Situation                                                 | Action                                                                                                                                                                                                                |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial setup failed                                      | Keep ingress closed. Check configuration, service logs and image availability. Retry activation after correcting the problem. First setup has no previous managed release.                                            |
| Activation failed, previous data format still compatible  | Inspect status for automatic fallback. If needed run `sudo vizzy rollback`, then verify status and doctor.                                                                                                            |
| Agent version must also change                            | Reinstall the previous verified DEB and activate its matching image references.                                                                                                                                       |
| Data format, media destination or persisted state changed | Stop all writers. Preserve the failed state. Agree how to reconcile subsequent writes and external effects. Restore matching snapshots into empty targets using the [full rollback procedure](STUDIO_RC.md#rollback). |

**Image rollback leaves the database, media and installed agent unchanged.** Never run two copies of the same scheduled feed against independent restored databases.

## Record playback timing

Timing is off by default. To collect a file for analysis, open a running display under **Operations → Walls** as an administrator. Check **Save session for export** and choose **Collect timing for 5 minutes**. The audience sees no overlay unless you request one separately. Return to **Saved timing sessions** after the run and choose **Download timing JSON** within 24 hours. See the [timing and export guide](PLAYBACK_TIMING.md#export-a-recording) for coverage and retention.

## Presentation previews

Open **Capacity → Presentation previews** for worker availability, outstanding renders and failures. **Retry** requeues a failed slide. **Refresh published previews** updates a selected project's current releases with the latest permitted data and retains the previous picture until replacement. Neither action changes the wall or overwrites saved history. Both require processing.manage. See [worker deployment and recovery](./CAPTURE.md).
