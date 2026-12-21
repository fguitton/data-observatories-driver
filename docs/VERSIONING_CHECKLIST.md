# Versioning delivery checklist

Starting point [dc8b65bc](https://github.com/dsi-icl/vizzy-studio/pull/201). A check records coverage under the approved decisions. Qualifications and compatibility limits are recorded with each item. Deferred and withdrawn items stay out of the implementation queue.

See the [cross-track work register](WORK_REGISTER.md) for follow-up outside versioning and the [accepted preview limitations](PRESENTATION_LIMITATIONS.md#saved-presentation-previews) for VER-29.

## Approved constraints

- Studio saves an entire project version. Formats release independently. Settings travel with content, secrets and permissions do not.
- Keep source in Git and visual history in MongoDB. Multiple slide versions can share the same Git commit. One ordinary Git push saves one presentation version for its final tip. Visual saves never create Git commits on their own.
- Protect main from direct Git pushes while preserving authorised Studio edits and merges. Keep the exact Studio fork base. Git-only branches use the latest saved version at the nearest matching commit.
- Collaborators share one review of precise inputs. No stale resolution, archive or merge should silently take newer work.
- Preserve historical identities and unknown provenance. A human publisher can release an eligible experiment. Withdrawal follows decision 121.
- Keep PR #201 in draft until physical qualification.

## Register

- [x] **VER-01** Immutable saved format snapshots, source SHA or explicit no code, branch identity, build result and captured settings. Old unknown provenance is explicit. Covered by saveVersion and migration rehearsals.
- [x] **VER-02** Transactional project counters and per-format release counters preserve original labels. Replay, counter loss and rollback are exercised by database tests.
- [x] **VER-03** One workspace head carries the experiment key, ref, origin, base, description and lifecycle. Format drafts share that key. Unknown legacy origin stays unknown.
- [x] **VER-04** Stage IDs remain stable in storage and old links. Studio shows the selected presentation and experiment. Upgrade recovers implicit identities without grouping distinct presentations by geometry.
- [x] **VER-05** Installation 6 separates duplicate experiment drafts by format, forks shared code and settings, names old refs and logs the mapping. Retains ambiguous work for owner review. Recovery names use IDs to keep private email addresses out of Git. Compatibility and replay tests cover both unassigned and shared drafts.
- [x] **VER-06** The installation 4 migration pairs unversioned history exactly once. Historical sources remain unknown unless verified through the release pin. The migration and publication guards have regression tests.
- [x] **VER-07** Save version holds the working copies in stable order and checks source and settings revisions inside the snapshot transaction. Save and merge tests cover races and failure rollback.
- [x] **VER-08** Prepared Git data, conditional ref writes and per-version activity share the publication transaction for the reference change. Rejected writes leave unreachable Git allocations for controlled reclamation. General media retention remains separate.
- [x] **VER-09** Studio author identity, stable no-reply address and version trailer are covered by the Git tests. Existing commits remain unchanged.
- [x] **VER-10** The Git tip and latest saved source are compared separately. A push records the tip immediately except when provenance or a visual merge needs review. Settings-only changes also remain visible.
- [x] **VER-11** Slides, Source and Split invoke the project save. No manual stage_save path remains. Saving is separate from publication.
- [x] **VER-12** Validation at save and merge records the outcome. Publication checks the immutable candidate and its dependencies again. Pending builds can be retried during review.
- [x] **VER-13** Two independent MongoDB clients saving one draft produce one version. Later changes stay in the draft. Unchanged saves report who saved the version when known.
- [x] **VER-14** The experiment flow records the saved base, source and settings with the relevant formats. An unknown source requires an explicit choice. See forkSource, versions and the workspace HTTP rehearsal.
- [x] **VER-15** Creator and management permissions guard rename and archive. Migration names legacy refs independently of email and removes the reserved stage pattern. Recovering old experiments updates the upstream while preserving the branch key.
- [x] **VER-16** Read-only archive guards cover slide edits, source, settings, merges, and unsafe direct push. Tests cover concurrent archiving and two cleanup workers.
- [x] **VER-17** Studio links and cached drafts check the project, format and experiment. An unavailable experiment in Versions cannot silently show main. Explicit links take precedence over remembered tab state.
- [x] **VER-18** Version graph tests cover shortcut edges, cyclic and incomplete histories and multiple best bases. A real merge no longer reverses a revert.
- [x] **VER-19** The server protects main, supports explicit import into an empty project and gives Studio merge instructions. Tested in the Linux application rehearsal and focused Git tests.
- [x] **VER-20** The dialog lists recent editors on both branches and explains persisted checkpoints. Merge saves edits across formats before resolving choices. Tests cover aborts, shared conflicts, changed drafts, transaction rollback and preserved bindings.
- [x] **VER-21** Slide merge tests exercise separate field choices, program parameters, cues, restart and replacement conflicts, additions and deletions.
- [x] **VER-22** The merge review exposes conflicting values, deletion and manual choices. Independent text hunks and resulting values are tested. History and Compare use VER-29. Showing those stills on individual conflict cards remains an authoring follow-up under AUT-06.
- [x] **VER-23** Manual conflict resolution and independent Git hunks are validated before committing. Covered by merge and shared review tests.
- [x] **VER-24** Version schema 2 preserves settings inline. Settings plans merge schedules, services, bindings and library keys. Save and merge tests cover races and conflicts.
- [x] **VER-25** Shared review choices use an input fingerprint and compare-and-swap. The transaction records completion. Competing decisions and completion are exercised by mergeIntoMain.test.ts.
- — **VER-26** Withdrawn at baseline. Restoring a version over the draft was withdrawn. Keep branching from historical versions.
- [x] **VER-27** Paired timeline. Branch-scoped draft, version ancestry, source SHA, author, release and build markers. Load first-parent changes on demand. Individual Git commits remain available as detail.
- [x] **VER-28** The Versions comparison shows slide, file and settings differences with a merge preview. It uses the selected immutable numbers and preserves project and format scope.
- [x] **VER-29** History and Compare use immutable [wall captures](./CAPTURE.md) with labelled layout fallbacks. The published image has a separate manifest so refreshing data leaves older comparisons intact.
- [x] **VER-30** Paged project comparisons and release history use summaries. The per-format list still reads all row metadata, but slide content stays on the server until selected. See the scale rehearsal below.
- [x] **VER-31** One automatic project version for a normal push, even with multiple commits. The ref and snapshots share a transaction. A verified merge saves once. Unsafe visual merges, unpaired legacy slides and missing bases stay explicitly unpaired.
- [x] **VER-32** Git ref refusals return direct advice and log an attributed refusal. Local development shows a bounded personal message for one day. Tests isolate the response by project, actor and age and omit token details.
- [x] **VER-33** Token access is rechecked and attributed separately from publish rights. A push can create a version. It cannot publish it.
- [x] **VER-34** The local SDK command and Vite simulator use the Studio browser channel with explicit slide sharing. A two-screen browser test checks real cue navigation. No application token is passed to the local server.
- [x] **VER-35** The authorised presentation endpoint and SDK development command supply real slide data, navigation and resolved media outside Git. Two-screen browser rehearsal covers controller navigation. Local preview renders program views, with Studio responsible for the visual canvas.
- [x] **VER-36** Format snapshots retain permanent release numbers. Project versions link source, settings and branch. Release pins and the publication journal preserve earlier choices without inventing missing history.
- [x] **VER-37** Authorised publishers can select a saved experiment directly, with branch provenance and the unmerged fix warning. The Linux release rehearsal covers rollback and restore.
- [x] **VER-38** `publications.ts` and Studio Release history record and review changes by format. Verified with the targeted release number and transition tests, including races and legacy baseline capture.
- [x] **VER-39** Publication review distinguishes new launches, already-running walls, signage and project-wide services. Current dependencies are rechecked at activation. No existing wall session is silently switched.
- [x] **VER-40** Controlled Git reclamation after source and destination verification. Includes failed Git preparation, partitioned packs, archived experiments, retained releases and interrupted cleanup. Only tracked Git objects are eligible. See OPERATIONS.md and gitRetention tests.
- [x] **VER-41** The server rejects a working copy, autosave or unverified saved candidate. Custom render projects save a sentinel through the publication path. External sites remain external.
- [x] **VER-42** Versions links releases, experiment divergence, comparisons, review and publication. The merge review covers active formats. Archived history remains visible on request.
- [x] **VER-43** Overview follows the selected experiment and links to its draft, Versions and recent activity. It distinguishes current releases from unpublished work.
- [x] **VER-44** Branch state compares the working tree with the paired version. An unpaired Git push does not claim a saved presentation. The editor uses the stable branch key for recovery.
- [x] **VER-45** The Studio bar shares the active presentation, experiment, save and release context across visual editing, source and split view. Link and selection regressions cover switches.
- [x] **VER-46** Creator, owner and operator management are separate from an editor’s merge and a human publisher’s release rights. Tested by the workspace roles and permission checks.
- [x] **VER-47** Audit records cover server-side saves, checkpoints, push outcomes, archive and reopen events, merges and publication changes. Cancelling a local dialog makes no server change.
- [x] **VER-48** Contextual notifications include live branch updates, review presence, personal refusal guidance and a seven-day warning for eligible automatic experiments. There is no separate notification inbox.
- [x] **VER-49** Studio project subscriptions refresh across gateways. A shared review polls its exact input set and keeps local choices if another editor completes it. Editor presence is advisory and expires after 90 seconds.
- [x] **VER-50** The storage index reuses Git segments and the gateway caches immutable pack indexes. See measured costs below. Mutable repository directories stay request-local.
- [x] **VER-51** Approved multi-format model. One version covers all active variants, unchanged snapshots can be reused and historical format membership is retained. Owners review ambiguous legacy groupings.
- [x] **VER-52** Updated Studio navigation and copy, Git guidance, staging and operations. Historic links and some internal stage names remain for compatibility.
- [x] **VER-53** Focused regressions cover parallel clients, stale inputs, Git pushes, history, restore and publication. Browser and gateway checks complement them. Physical wall qualification is outstanding.
- [x] **VER-54** Upgrade repairs implicit stage IDs and duplicate drafts before enabling uniqueness. Retain legacy snapshot fields and the branch join key for historical reads and recovery. Destructive field removal remains gated on compatibility.
- — **VER-55** Withdrawn at baseline. Presentation content in the Git tree was withdrawn. Keep authoritative slides in MongoDB and large media outside Git.
- [x] **VER-56** Studio forks keep their exact visual bases. Git-only branch creation takes the latest saved version at the nearest matching commit. Missing history still requires a choice.
- [x] **VER-57** Approved first-clone starter and explicit import supersede the empty initial Git commit. Pure visual saves use explicit no-code status.
- [x] **VER-58** Starting from a historical snapshot reuses a matching automatic experiment for its creator. The idle sweeper protects modified, reviewed and active branches. See releaseNumbers and fork tests.
- [x] **VER-59** A release can start a named fix experiment. Version warnings follow actual ancestry including second parents. Branch state labels the common release as a starting point.
- [x] **VER-60** The push path preserves both drafts, validates the combined result and only archives the exact merged source. Tests cover stale destination and source, missing programs and conflicts.
- [x] **VER-61** No promote or destructive restore action remains. Branch creation pairs source and visual drafts. Compatibility routes still used by clients remain.
- [x] **VER-62** Authorised fast-forward reopen requires a clean archive. Rebase on the latest saved main version at the common commit. Tests cover shared SHAs and dirty drafts.
- [x] **VER-63** Publication, rollback and restoration preserve per-format release numbers. Release history and Gallery feed tests cover independent format pointers and visibility.
- [x] **VER-64** Withdrawal review targets one format. Matching Gallery bindings are ended with revision guards and signage is notified. Rollback keeps current sessions. Bindings and stop records commit with withdrawal. A delayed launch must recheck publication.

## Merge safety milestone

- VER-10 and VER-11. Source and Versions compare the Git tip to the branch's saved source. A push without a paired version remains visible as such. Equal timestamps no longer mask slide edits. Settings comparisons remain open.
- VER-16 and VER-20. Archived refs reject file and settings saves. A Studio merge includes unchanged active formats with heads, and conflict messages identify checkpoints saved before review. Still check every live editing path and formats without a head.
- VER-18 and VER-21. The graph rejects incomplete, cyclic, disconnected and criss-cross histories without a unique best common ancestor. An older shortcut in the graph cannot override a more recent shared edit.
- VER-21 and VER-22. Visual merges resolve independent fields separately. Changes to parameters, cues and restart behaviour combine within the same screen program. A program replacement still needs a whole-program decision when its counterpart was edited.
- VER-60. A Git merge checks the exact saved source and destination, flushes and fences both working sets and validates the combined result before changing slides or archiving a source. Ambiguous tips, later edits, missing programs and conflicting slides leave the source open. The push records the review outcome. Durable shared review and settings checks remain open.

Focused evidence lives in the workspace merge, pushed merge and save tests, plus the version graph, slide merge, branch state and version list unit tests. A checked entry requires the whole requirement, including its user-facing behaviour.

## Project version storage milestone

- VER-01, VER-02 and VER-03. Paired versions now have project-scoped numbers, explicit parent IDs derived from saved snapshot edges, and recorded program settings. Unknown ancestry remains null. The format set still needs completion for experiments that have only some working copies.
- VER-04 to VER-06. Installation schema 3 automatically upgrades paired versions to schema 2. The previous per-format labels remain available. Interrupted startup, a previous installation 2, missing counters and repeated upgrades have focused regression coverage. Unpaired historical snapshots still require the separate provenance and owner-review work.
- VER-10, VER-12 and VER-24. Settings-only edits produce a new version with the same Git source. Studio and pushed merges use the same three-way settings comparison and check both inputs again before committing. The merged configuration is the input to validation. Review, preview and publication use recorded settings for new versions and retain existing pins. Run the browser acceptance flows again before closure.
- VER-38 and VER-63. Release numbers continue to belong to individual formats. Numbers allocated for project saves roll back on transaction failure. Publication event history is covered below.

Focused evidence includes migrationCompatibility.db, upgrade.db, the versioning workspace tests, deployment transitions on Linux, and the development seed rehearsal. No physical qualification is implied by these checks.

### Protected Git and experiment ownership

- VER-09, VER-19, VER-32, VER-33, VER-47 and VER-57. The project endpoint refuses direct main updates, including fast-forwards, except explicit first import. Clone still seeds an empty workspace. A Git protocol refusal inside HTTP 200 records denial. Studio commits use contributor no-reply addresses and version trailers on version saves. Imported Git identities remain untouched. Verify token audit visibility and the staged application import with browsers.
- VER-14–16, VER-46, VER-56 and VER-58. Experiment creation now records provenance, saves the selected starting point, and seeds format heads with settings. Ambiguous Git ancestry waits for a shared choice. Management uses the creator, current project owner or an authorised operator and requires edit access. Archived drafts reject late visual writes. Reopening a historical version reuses the author’s unsaved automatic experiment. Automatic idle archival and older experiments with unknown provenance need further review.
- VER-62. A Git reopen requires a unique common main version, an authorised caller, fast-forward history and clean drafts. The starting slides, settings, ref and audit change together. Otherwise the author can explicitly restore the draft. Owner notification and reopening history still require follow-up.

Regression evidence in pushedMerge.test.ts covers real Git responses, commit metadata, competing base choices, a stale visual editor and three archived push outcomes. The database fixture is a disposable replica set.

### Shared conflict review

- VER-21–25 and VER-49. The editor shows old, main and experiment values and supports separate Git hunk choices and manual text. A schema 1 review in `workspaceMergeReviews` binds the project, both refs, both settings and every working copy to a single review ID. The latest shared choices are checked by revision. The successful merge, completed review, archive and new version commit together. Other open review dialogs poll every three seconds and retain private changes for comparison. Broader project events, detailed spatial labels and updating an experiment from main still need review.
- VER-14 and VER-56. A Git import into a project with an unsaved visual draft requires an explicit first save in Studio. Git never snapshots the current working tree. The Linux release rehearsal now checks this before opening the original editable layer.

Focused tests exercise a pair of writers racing to share and complete the same review, Git hunk choices and marker refusals, stale review inputs, first-open ancestry and settings validation. Review state is server-side. Include the collection in Mongo backups along with versions, settings and workspace objects.

### Publication and restore milestone

- VER-38 and VER-63. The release pointer, any first publication number and the ordered event commit together. Release history selects a saved snapshot by ID. Restore and rollback reuse the preview and never change working copies. Each format has independent history.
- VER-39 and VER-64. Impact filters active walls by format, lists signage and other formats sharing services and distinguishes withdrawal. Review and activation read the durable code bundle and verify the referenced library records and pinned indexes. This is a dependency check, not a byte-by-byte audit of the media store. Check visual-only media and custom-render paths separately.
- VER-05. Migration rejects circular ancestry and damaged version numbers. An interrupted schema transition can resume with its explicit pending-number marker. The publication log has its own schema 1 with a baseline for legacy pointers and validation during upgrade and restore.

### Format completion and historical source decisions

- VER-01, VER-07, VER-13 and VER-51. Saves materialise unopened active formats, fence format membership and preserve the original set in earlier versions. New formats on experiments keep an explicit initial blank slide. Changes to independent slides require a decision in Studio. Git automation requires every format to have a head.
- VER-05, VER-06 and VER-36. Historical slides without a linked version require a source decision on first save. Confirmed decisions are scoped to the code revision, settings and original snapshots. A historical fork with a known release pin retains that proven source. The Versions screen now asks owners to confirm imported format groupings. Confirmation is conditional on ownership, the exact imported list and its review state.
- VER-14 and VER-56. First-push source lookup projects the schema version alongside the Git SHA and project number. The regression covers a unique result and a second version with the same code.
- VER-38. Linux acceptance at 2ce61137 exercised the published experiment through Release history and verified rollback and the release log. A later Git test in that run caught the schema projection error above.

### Comparison milestone

- VER-28 and VER-30. Versions includes a paged project comparison using the indexed project and branch ordinals. Saved tips, format changes, slide changes, settings keys and Git line counts are compared without writing objects. CodeDiff opens individual text differences on demand. The verdict checks saved inputs and reports uncertainty on incomplete history. The older format history and release chooser still load snapshot content.
- VER-37 and VER-59. Publish and the release list check actual reachability including second parents. An experiment's common release is labelled as a starting point. Tests cover outstanding fixes, merged fixes and missing ancestry.
- VER-06. The Linux upgrade rehearsal now checks the HTTP 409 source decision and confirms the exact current code revision before saving a historical snapshot.

### Project events and idle experiments

- VER-16 and VER-58. The daily sweep checks the original automatic ref, 30 days of inactivity, no saved or unsaved work, no review, no active preview, no bound display and unchanged settings. The two-sweeper race test covers automatic versus manual, all protection cases and a single durable activity record. Restored and renamed refs are exempt.
- VER-49. Project updates use the existing cluster relay. Studio pages refresh their own lists and review state. A connected editor receives an archive warning without replacing a draft. The browser acceptance case opens Versions on the second gateway before pushing through the first.
- VER-38. Both browser rehearsals select the intended release by its identity. A merge checkpoint may be newer than the previously published version.

## Installation 4 and preserved history

- VER-04 to VER-06. The upgrade report counts missing versions by project and lists imported format groups. Historical pairing writes the link and the new version together. Interrupted numbering can resume. The source flag is checked against both records on restore. Old unpublished slides require a new intentional save. Known releases keep their original pointers.
- VER-53. Linux deployment contracts, migration replay and the Gallery visibility fixture cover the new installation boundary, owner review and project notifications. No production data is used.

## Git storage and acceptance

- VER-50. Reproduce the synthetic workload with `bun --no-env-file --conditions=production apps/web/tools/version-scale.ts`. It creates 100 revisions and 30 branches in memory and measures actual Git upload-pack, merge and history. It excludes HTTP latency and remote storage. With Git on Linux under WSL and Bun 1.4.5 the original 47d13bfa took 1480, 1698, 173 and 27 ms for clone, fetch, merge and history. The indexed implementation took 234, 102, 52 and 15 ms. Total stored bytes after the merge fell from 82,167,897 to 9,981,974. This is one run. Object reads rose from 31 to 70 for a clone, so test representative storage latency. The gateway batches reads and caches native indexes, and discards private refs when each request ends.
- VER-40. Restore follows all index entries, including archived heads and release pins. A missing earlier part fails even with warm local indexes. Do not remove packs based on age. Safe deletion of unreferenced objects remains separate.
- VER-05, VER-06 and VER-56. The HTTP fixture now inserts old records before gateway startup, resolves the starting version of the pushed branch and confirms unrecorded source before saving. The replacement rehearsal checks installation 5.

## Connected local preview

- VER-33 to VER-35. The GET-only presentation endpoint resolves branch or numbered slides, program settings and authenticated library requests. The HTTP rehearsal checks missing credentials, historical data, pending and resolved branches, invalid formats and revocation. The browser connection shares only selected slide metadata and linked media. The SDK playground test covers actual cues, wrapping, controller navigation and two tiles. Rendering arbitrary Konva layers inside the SDK simulator remains outside this implementation.
- VER-11 and VER-53. Save dialog checks reflect the full-project scope. The Git panel test verifies both live URLs and normalises only the generated URL in the example before comparing to the reviewed Linux image. Audit checks target the interactive outcome filter.

### Upgrade and concurrency recheck

- VER-03, VER-05 and VER-54. Installation 6 reconciles duplicates before creating the unique working-copy index. Older drafts retain their identity, edits and ancestry on separate experiments. Starting an editor never resolves duplicate heads. Missing stage IDs are normalized on upgrade and rejected on a ready restore. Old implicit refs receive independent settings during upgrade. New refs no longer reserve the former generated name pattern.
- VER-08 and VER-13. Conditional writes update only the fields being changed. A concurrent visit, format fence or merge marker survives a source save, rename and base selection.
- VER-33. The Linux HTTP rehearsal checks the two refused requests after revocation independently, once for reading the presentation and once for Git.
- Evidence includes 56 selected migration, working-copy and merge tests, a six-case repeat including installation 5, and the five Linux agent deployment checks. The original branch key remains the cross-format join key. Unknown ownership stays subject to project management permissions.

### Shared draft feedback and personal Git refusals

- VER-13 and VER-20. An unchanged save now reports the precise version it compared inside the transaction. It includes the recent author's display name when available. A changed working set still stops the save. The merge dialog shows display names from a short-lived editor presence collection across gateways, deduplicated by account and branch.
- VER-32, VER-33 and VER-48. Local development projects one day's latest personal refusal from the audit log. The editor sees a bounded branch name, time and fixed guidance. The message excludes the token reference, diagnostic payloads and other people's push attempts. Expired credentials still require sign-in.
- Ten targeted tests passed for protected pushes, private activity, migration replay, concurrent format creation, settings and unchanged-save attribution. The Linux HTTP fixture exercises both branch visits, duplicate heartbeats and a rejected push.

### Review of source retention and reopen provenance

- VER-08 and VER-40. Git writes record project-scoped allocation receipts. The optional maintenance pass uses the installation coordinator, object inventory and verified Git history. It ignores untracked bytes and retains all live segment references. The Git retention checks passed for MongoDB, a simulated object store and an isolated SeaweedFS 4.58 S3 rehearsal. No production store was touched.
- VER-62. A targeted CI failure showed the reopened base was passed on the old read object. Passing it on the write patch persists the exact base without overwriting newer workspace metadata. Seventeen Git push and reopen cases passed on the correction.

### Studio navigation and history review

- Sixteen focused checks covered Studio links, versions and publication impact. Twelve MongoDB cases covered competing clients, history projection, merge rollback, archive attribution, reopening and Git retention. The Git audit assertions verify the event in both directions.
- Seven focused bus checks covered restart, handback, relaunch and withdrawal on a replica set. Injecting a stop audit failure rolls back the binding and pointer. The test also covers a late launch, another format, a live session and a different project.
- A per-format timeline still transfers metadata for the complete graph. Only draft and parent pairs are compared in batches. Publication preview fetches the selected saved snapshot separately.

## Paired history and storage follow-up

- VER-27, VER-31 and VER-56. Two Studio forks from different visual versions of one Git commit both received the same two-commit push. Each retained its own parent, immutable slides and later draft edits. A separate test reopened an archived branch using the latest saved visual version at the shared commit.
- VER-29. The disposable replica-set and Chromium checks cover cold backfill, cross-tile compositing, expired execution leases, immutable history, permission changes and withdrawal. Historical formats with no recorded geometry use the stage layout at queue time. Physical GPU and media qualification remains outstanding.
- VER-50. Run `bun --no-env-file --conditions=production apps/web/tools/version-scale.ts --s3` with the five VIZZY_S3 connection variables for a disposable test bucket. The fixture uses a random prefix and deletes its test keys in a finally block. The in-memory default stays offline.
- On Windows with a disposable SeaweedFS 4.58 endpoint, 100 revisions and 30 branches, read-ahead in groups of four reduced clone/fetch times at 0, 10 and 30 ms added per storage operation from 1438/1042, 2267/1824 and 3686/3035 ms to 1010/864, 1279/1162 and 1706/1302 ms. One run per condition. The client uses 70 object reads. This measures Git pack delivery to a local client with simulated delay. Real inter-host throughput, replication, jitter, competing users and physical display playback still need qualification.
