# Versioning delivery checklist

Starting point [dc8b65bc](https://github.com/dsi-icl/vizzy-studio/pull/201). Each item needs evidence before closure. "Existing" identifies behaviour to preserve and verify. Deferred and withdrawn items stay out of the implementation queue.

## Approved constraints

- Studio saves an entire project version. Formats release independently. Settings travel with content, secrets and permissions do not.
- Keep source in Git and visual history in MongoDB. Multiple slide versions can share the same Git commit. An ordinary push alone does not save a presentation version.
- Protect main from direct Git pushes while preserving authorised Studio edits and merges. Resolve ambiguous ancestry explicitly.
- Collaborators share one review of precise inputs. No stale resolution, archive or merge should silently take newer work.
- Preserve historical identities and unknown provenance. A human publisher can release an eligible experiment. Withdrawal follows decision 121.
- Keep PR #201 in draft until physical qualification.

## Register

- [ ] **VER-01** Partial at baseline. A version pairs snapshots, a source SHA or null, note, author and build. Add durable project ordinals, version parents, settings identity, format coverage and provenance.
- [x] **VER-02** Transactional project counters and per-format release counters preserve original labels. Replay, counter loss and rollback are exercised by database tests.
- [ ] **VER-03** Partial at baseline. Branch keys and named refs exist. Working copies and ownership are separate. Record the precise branch point, creator, lifecycle and active format set.
- [ ] **VER-04** Partial at baseline. The Studio bar distinguishes project, presentation and experiment. The old stage identity and terminology still surface in places.
- [ ] **VER-05** Partial at baseline. Extra unassigned mutable heads are preserved as legacy experiments with empty source heads. Report per-project disposition, shared or missing links and unsupported cases. Do not invent a historic code pairing.
- [x] **VER-06** The installation 4 migration pairs unversioned history exactly once. Historical sources remain unknown unless verified through the release pin. The migration and publication guards have regression tests.
- [ ] **VER-07** Existing behaviour to verify. One save flushes slide state and stages code, snapshots and version together. Slide-only saves leave Git alone. The scope is available working copies. Settings and missing formats are separate gaps.
- [ ] **VER-08** Partial at baseline. Existing attributed pushes use transactional head staging. New refs follow a separate path. Objects can be written before the transaction. Reconcile orphans against all live, archived and pinned references.
- [x] **VER-09** Studio author identity, stable no-reply address and version trailer are covered by the Git tests. Existing commits remain unchanged.
- [ ] **VER-10** Defect at baseline. A clean Git tree can be ahead of the last version. The UI can report all changes saved. Equal timestamps can hide changed slides. Derive one server-side comparison for code, slides and settings.
- [ ] **VER-11** Existing behaviour to verify. Slides, split view and Source share Save version. Keep the distinction between syncing a draft, saving a version and publishing.
- [ ] **VER-12** Existing behaviour to verify. Pending, passed and failed results exist. Pending builds can be retried on review. A successful build is not proof that dependencies are unchanged. See 24 and 60.
- [ ] **VER-13** Partial at baseline. Ordered local queues, snapshot transactions and revision comparisons guard writes. Demonstrate two-gateway races, report who saved and retain post-save edits. Require tested outcomes before adding a new lock.
- [ ] **VER-14** Partial at baseline. Forking a specific snapshot creates the ref and linked working copies together. Experiments created from the main bar take another path. The slides can be based on a later version when opened. Pin the fork point immediately.
- [ ] **VER-15** Partial at baseline. Validation, rename and name suggestions exist. Add durable creator, lifecycle and ownership checks. Preserve history under rename.
- [ ] **VER-16** Defect at baseline. The archive flag hides refs and blocks saving versions. A current archived head still accepted a file mutation. Fence every edit path including open sessions. Add safe lifecycle rules for idle experiments.
- [ ] **VER-17** Partial at baseline. A branch key follows several Studio views. Verify deep links, reload, project navigation, tab switches and branch changes consistently preserve the selected format and experiment.
- [x] **VER-18** Version graph tests cover shortcut edges, cyclic and incomplete histories and multiple best bases. A real merge no longer reverses a revert.
- [x] **VER-19** The server protects main, supports explicit import into an empty project and gives Studio merge instructions. Tested in the Linux application rehearsal and focused Git tests.
- [ ] **VER-20** Defect at baseline. The final Studio merge has strong transactional checks. Earlier saves can persist even when the dialog reports nothing changed. A slide-only merge can omit an unchanged format. Settings are not merged.
- [x] **VER-21** Slide merge tests exercise separate field choices, program parameters, cues, restart and replacement conflicts, additions and deletions.
- [ ] **VER-22** Partial at baseline. Conflict descriptions and side selection exist. Present actual values and a resulting preview. Distinguish deleted content and support independent choices. Stored stills are optional for the first pass.
- [x] **VER-23** Manual conflict resolution and independent Git hunks are validated before committing. Covered by merge and shared review tests.
- [ ] **VER-24** Missing at baseline. Settings have a mutable counter. A version has no immutable settings snapshot, a settings-only edit is absent from the save comparison, and Studio merge does not reconcile settings.
- [ ] **VER-25** Partial at baseline. Review fingerprints invalidate stale conflict choices. There is no shared durable case for a Git merge awaiting visual resolution. Give collaborators a shared outcome and require a fresh review after either side changes.
- — **VER-26** Withdrawn at baseline. Restoring a version over the draft was withdrawn. Keep branching from historical versions.
- — **VER-27** Deferred at baseline. The handoff defers a unified timeline. Keep Git and visual history linked by exact IDs even if presented separately.
- [ ] **VER-28** Missing at baseline. Divergence summaries exist. A version-to-version or branch-to-main content comparison is missing.
- [ ] **VER-29** Missing at baseline. Per-version stored slide images for history are missing. Defer capture technology until decision 13b. Text and structured comparisons can ship independently.
- [ ] **VER-30** Missing at baseline. The Versions path reads stage history and computes lists on the client. Add paged, projected summaries and measure large histories.
- — **VER-31** Deferred at baseline. An ordinary push changes the committed code. Save version pairs it later. Some pushed merges create a merge version. Keep automatic versions per push deferred as recorded in the handoff.
- [ ] **VER-32** Partial at baseline. Basic refusal messages exist. Give users an actionable next step for stale, protected, dirty and archived refs. Attribute and record refusals, including the affected branch.
- [ ] **VER-33** Existing behaviour to verify. Scoped tokens check the current account and project edit eligibility. Read and push scopes are distinguished. Renewal notices and richer refusal feedback remain adjacent work.
- [ ] **VER-34** Missing at baseline. The standalone development workflow exists. A connected local-server session in Studio is a distinct missing capability. Mark it local to the developer.
- [ ] **VER-35** Missing at baseline. No agreed local slide-data interface. Offer an explicit read-only snapshot API keyed by branch, version and format before considering any write-back.
- [ ] **VER-36** Partial at baseline. Code-backed releases pin source, pack, compiled artifact and configuration. Publication targets a snapshot. There is no uniform first-class release record with branch and version links for every case.
- [ ] **VER-37** Existing behaviour to verify. Eligible versions from experiments can be published. Preserve branch attribution and warn before replacing a release whose changes are absent from main. Verify archived and legacy paths.
- [x] **VER-38** `publications.ts` and Studio Release history record and review changes by format. Verified with the targeted release number and transition tests, including races and legacy baseline capture.
- [ ] **VER-39** Partial at baseline. Service and display impact checks exist. Add signage transition timing, dependency availability, state compatibility and an explicit distinction between publishing and withdrawing.
- [ ] **VER-40** Missing at baseline. There are storage and asset protections. A complete version, publication and Git reachability policy with recovery and cleanup checks is missing.
- [ ] **VER-41** Existing behaviour to verify. The publish path rejects mutable, autosave, unpaired and failed candidates. The custom-render path creates a saved sentinel. Retain this server-side invariant.
- [ ] **VER-42** Partial at baseline. Releases and experiments are visible. The divergence request is for one format and gates Merge, while the operation spans formats. Add whole-project impact and history.
- [ ] **VER-43** Partial at baseline. Overview shows draft, published content and recent activity. Tie these to the same branch-wide comparison and link directly to a review of the differences.
- [ ] **VER-44** Defect at baseline. A nonempty clean commit can be labelled Saved as a version after an ordinary Git push. Compare against the paired version and identify the author, pending changes and last good preview.
- [ ] **VER-45** Existing behaviour to verify. The Studio bar provides presentation, experiment, save and publication context. Verify the derived status in every mode as part of 10 and 44.
- [x] **VER-46** Creator, owner and operator management are separate from an editor’s merge and a human publisher’s release rights. Tested by the workspace roles and permission checks.
- [ ] **VER-47** Partial at baseline. Save and Studio merge have transactional audit hooks. Complete attribution for automatic saves, ignored or refused pushes, archival, reopening and release pointer changes.
- [ ] **VER-48** Missing at baseline. No durable recipient-specific notification workflow for these events. Start with in-context updates for affected editors, independently of a future notification inbox.
- [ ] **VER-49** Partial at baseline. Source and merged slides have announcements. Include complete branch, archive, version and conflict state on all gateways. Reconcile from durable state after a missed event.
- [ ] **VER-50** Missing at baseline. Full-history packs are stored and repositories reconstructed for requests. Benchmark pack growth, clone, merge and concurrent access before adopting another service.
- [ ] **VER-51** Defect at baseline. The UI treats formats as variants of one project. A merge can save only changed formats. Persist an explicit full set of format references, reusing unchanged content.
- [ ] **VER-52** Partial at baseline. Much legacy copy has gone. Finish terminology, route and documentation alignment. Keep Git vocabulary in developer-facing explanations.
- [ ] **VER-53** Partial at baseline. The existing suite is substantive. Promote the counterexamples in this report into permanent tests, then exercise stale tabs, multiple gateways, publication and restored history.
- [ ] **VER-54** Missing at baseline. Legacy flags, mutable heads and stage references still participate in compatibility. Remove them only after a recorded migration proves every retained history is readable.
- — **VER-55** Withdrawn at baseline. Presentation content in the Git tree was withdrawn. Keep authoritative slides in MongoDB and large media outside Git.
- [ ] **VER-56** Partial at baseline. A Git-created ref is real. Opening it takes main's saved slides at open time instead of a recorded common version. Deletes are refused. Capture an explicit base or present a choice.
- [ ] **VER-57** Missing at baseline. First Git read can seed a starter and a first experiment may create an empty commit. There is no universal root on project creation. Resolve this alongside the existing first-read and push-first promises.
- [ ] **VER-58** Partial at baseline. Starting from an older snapshot suggests an experiment name. Automatic ownership, reuse, idle archival and a consistent origin banner remain.
- [x] **VER-59** A release can start a named fix experiment. Version warnings follow actual ancestry including second parents. Branch state labels the common release as a starting point.
- [ ] **VER-60** Defect at baseline. Clean pushed merges exist. The source is selected by latest saved version. Newer work may be hidden. Slide movement and archival occur before build validation. Conflicts leave no durable resolution on the receiving branch.
- [ ] **VER-61** Partial at baseline. Promote and destructive restore are removed. Some legacy names and routes still implement live features. Replace their callers before removal.
- [x] **VER-62** Archived push requires an authorised user, fast-forward history, a unique saved base and no unaccounted draft. Reopen tests include a shared code commit and newer slide edits.
- [x] **VER-63** Publication, rollback and restoration preserve per-format release numbers. Release history and Gallery feed tests cover independent format pointers and visibility.
- [ ] **VER-64** Existing behaviour to verify. Withdrawal review and release information exist. Decision 121 ends matching Gallery presentations. Verify failure between pointer change and cleanup, unaffected formats and signage resumption.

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
