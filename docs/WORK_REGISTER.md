# Vizzy V2 work register

Updated 21 December 2026 against `feat/studio-integration` including local changes through the media replacement work. [PR #201](https://github.com/dsi-icl/vizzy-studio/pull/201) stays on hold until [physical qualification](STUDIO_RC.md#physical-qualification-before-merge).

This is the working update to `port-gaps-at-fb64b1bb.md`. Keep that handoff and its five inventories as the dated baseline. Its 353 entries count features that were missing or partial **then**. The index below preserves all IDs, including GAL-01, GAL-76 and GAL-91 from the Gallery inventory omitted from the handoff's Gallery section. The index records updates or scope decisions for 114 IDs, including partial changes. Another 234 retain their original assessment pending a fresh check, and five depend on facility API v1. These are tracking counts, not a completion percentage.

## What changed

- **Versioning.** The [delivery checklist](VERSIONING_CHECKLIST.md#register) covers the 48 handoff items within 62 checked decisions and two withdrawn entries. Main rejects direct pushes. A normal push saves one project version for its final tip. Multiple visual saves can share that tip. Studio forks from the exact selected version. Git-only branches use the latest saved version at the nearest matching commit. Ambiguous imports and unsafe merges still need review. VER-27 and VER-31 are implemented. Keep the compatibility fields and measure large per-format histories before further storage changes.
- **Room continuity.** Takeovers survive gateway changes (GAL-48, `3cf0992a`). Decision 121 supersedes the earlier expectation in GAL-16. Withdrawal ends matching Gallery presentations atomically and rejects late launches (`43c76417`). Rolling back a release leaves current sessions running.
- **Operations and media.** Lost audit writes now count under Needs attention (OPS-44, `dc8b65bc`). Shared media removal and restore, current browser records and Gallery chrome changes landed through `0d774b84` (AUT-61, AUT-103, OPS-100, PLT-78, PLT-88, GAL-01, GAL-17, GAL-73, GAL-76, GAL-91). Retest these behaviours when changing access or device identity.
- **Capture.** Decision 13b is settled for server-rendered stills. [Worker and data contract](CAPTURE.md) · [Accepted limits](PRESENTATION_LIMITATIONS.md#saved-presentation-previews). No further renderer work is required for this iteration.

### Preview coverage at e5aa3945

| Scope                                          | Delivered                                                                                                                                                             | Boundary                                                                                                                                        |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| AUT-01, AUT-02, AUT-03, PLT-80                 | Offline wall rendering, distributed leases, fingerprint reuse, stored WebPs and authorised reads. Dedicated mode uses the web image with `VIZZY_CAPTURE_WORKER=only`. | No public capture endpoint or wall credential. Qualify the production sandbox and resources before deployment.                                  |
| VER-29, AUT-05, AUT-06, AUT-21, GAL-09, GAL-26 | History and Compare use immutable images. Published images refresh separately. Controller sidebar and signage consume published stills.                               | Per-conflict images, other controller surfaces and continuous draft thumbnails need their own checks. Author-chosen art stays independent.      |
| AUT-04, AUT-35, AUT-109, AUT-111, AUT-113      | SDK readiness and a frozen public state shared by all tiles.                                                                                                          | Capture samples and opt-in checkpoints do not guarantee live recovery when a provider fails. Check canvas previews and live data independently. |
| OPS-69                                         | Capacity shows queue health, failures, retry and published refresh.                                                                                                   | The browser check covered two screens. Only synthetic pixels exercised 64-tile composition.                                                     |

## Five work items and evidence

Implemented and tested locally. The checks below identify which behaviours were exercised and where the evidence stops.

1. **Protect controller grants and device identity** (GAL-30, GAL-51). Implemented locally. See [upgrade and rollback](BUS_AUTH.md#device-identity-upgrade) and the [external controller migration](../packages/sdk/README.md#external-gallery-controllers). Run `bun tools/room-identity-check.ts` from apps/web to check device migration, role reuse, concurrent enrolment, cross-origin renewal, navigation and reload in Chromium. The focused credential tests also cover expiry, terminal refusal and explicit revocation. Native and SDK controls also ran in Chromium with two gateways. The SDK source changes still need distribution.
2. **Make room handovers predictable** (GAL-03, GAL-31, GAL-40–44, GAL-56, GAL-58–59, OPS-02). Implemented [launch fencing and recovery](BUS_AUTH.md#room-sessions) including Gallery action attribution and signage return (GAL-49, GAL-66). Six Chromium journeys across two gateways covered reload, takeover, relaunch and SDK control. Fifteen Mongo checks covered restart, withdrawal, signage, late joins and stale actions. Unknown device presence stays distinct from offline. Historical sessions have no inferred start time. Physical screen output remains unqualified.
3. **Contain failed programs and stale feeds** (AUT-67, AUT-68, AUT-109–111, OPS-52–55). Implemented [cross-owner retry limits and feed recovery](WORKSPACE_STAGING.md#program-recovery) and [draft input choices](STUDIO_LIVE.md#test-a-controller-without-a-wall). The two-owner Mongo tests cover forced loss, fenced recovery, approved input isolation and stale callbacks. They do not reproduce a whole node crash. Capacity shows recent problems and current slots. Long-term slot trends, log search and a daily log quota remain separate work. Provider replay still needs application deduplication.
4. **Connect visual and code authoring** (AUT-29–34, AUT-16–18, AUT-52). Implemented [editing round trips and previews](STUDIO_LIVE.md#moving-between-slides-and-source). The selected layer, slide and format survive switching. Current-file type hints and compiler links complement the retained build. Two-gateway Chromium checks covered two editors, a controller, a failing build, adjacent tiles, recovery and a separate concurrent Git push. The temporary supervisor used the real compiler and a fixed voting fixture. No OCI isolation or performance guarantee follows from this. Preview grids stop at four tiles. No duration forecast or full project type check yet.
5. **Make shared media replacement safe** (AUT-55–60, OPS-63, OPS-67). Implemented [review and replacement](PROJECT_LIBRARY.md#replace-media-in-drafts) in project and shared libraries. Ten focused tests cover two projects, active experiments, protected releases, failed processing, concurrent edits, transaction rollback, Trash, restore and storage totals. Five Chromium journeys covered shared and project replacements, undo, operator restore and Operations storage. These use catalogue fixtures, so they do not exercise object transfer. The review covers layer URLs, deep zoom IDs and project library keys. Uploads remain distinct. File integrity checks (AUT-55), a common picker across every surface (AUT-59), custom program parameters and physical storage reconciliation remain open.

Run the focused checks for each change. Before lifting the hold, also record the physical wall, GPU, sandbox, media timing and network results in the release qualification record. Facility integrations OPS-84–88 wait for facility API v1. Keep withdrawn items, pilot template exclusions and listing decisions out of the active queue.

## Recommended follow-up

1. **Qualify the upgrade on a staging cluster.** Distribute the controller helper to a test consumer, upgrade two gateways with enrolled devices, then exercise reconnection, revoked access and rollback. Run the failure and live editing journeys with real OCI guests and terminate a node while it owns a feed. Capture the gap and replay behaviour. Keep the physical room hold in place.
2. **Find and repair the right screen** (OPS-03, OPS-09, OPS-18, OPS-22, OPS-30). Recheck the current enrolment and position model. Demonstrate that stale or duplicate connections cannot impersonate a healthy tile. Give an operator enough evidence to identify a single bad position, authorise a repair and confirm its outcome.
3. **Propagate permission changes and incidents** (PLT-08, PLT-11, PLT-14–15, OPS-13, OPS-45–47). Check revocation across already open tabs and gateways, including impersonation. Connect confirmed failures to the people who can act, with deduplication, acknowledgement and recovery.

These are proposed checks against the current implementation. Their IDs retain the baseline assessment until reviewed.

## Handoff index

Use the IDs in the five original inventories for detailed criteria. **Updated** means delivery or a change in scope recorded above. It can cover only part of an entry. The other columns preserve the original assessment for items awaiting a fresh check. Move an ID when evidence changes and record the remaining boundary above.

### Versioning (48)

All listed items have an update in the [versioning register](VERSIONING_CHECKLIST.md#register).

- **Git pushes as versions** — VER-08, VER-09, VER-19, VER-31, VER-32, VER-34, VER-35, VER-50, VER-56, VER-60, VER-62.
- **Merging and conflicts** — VER-22, VER-23, VER-24, VER-25.
- **Releases, history and Compare** — VER-27, VER-28, VER-29, VER-30, VER-36, VER-38, VER-39, VER-40, VER-42, VER-63.
- **Version and branch model** — VER-01, VER-03, VER-04, VER-10, VER-13, VER-15, VER-16, VER-17, VER-43, VER-44, VER-46, VER-49, VER-51, VER-57, VER-58.
- **Notifications, migration and tests** — VER-05, VER-06, VER-47, VER-48, VER-52, VER-53, VER-54, VER-61.

### Authoring (94)

| Area                      | Updated                                                                         | Partial at baseline                                    | Missing at baseline                            | Waiting |
| ------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------- | ------- |
| Source and build feedback | AUT-04, AUT-29, AUT-30, AUT-31, AUT-32, AUT-33, AUT-34                          | —                                                      | AUT-37                                         | —       |
| Media                     | AUT-56, AUT-57, AUT-58, AUT-60                                                  | AUT-55, AUT-59, AUT-62                                 | AUT-11, AUT-63, AUT-64, AUT-65, AUT-74         | —       |
| Previews and stills       | AUT-01, AUT-02, AUT-03, AUT-05, AUT-06, AUT-113, AUT-16, AUT-17, AUT-18, AUT-21 | AUT-07, AUT-15, AUT-20, AUT-22                         | AUT-09, AUT-12, AUT-13, AUT-14, AUT-19, AUT-23 | —       |
| Live elements and data    | AUT-109, AUT-110, AUT-111, AUT-35                                               | AUT-24, AUT-26, AUT-36, AUT-39                         | AUT-25, AUT-27, AUT-28, AUT-40, AUT-41         | —       |
| Live on a display         | AUT-52                                                                          | AUT-42, AUT-43, AUT-44, AUT-45, AUT-48, AUT-50, AUT-53 | AUT-49, AUT-51                                 | —       |
| Projects and formats      | —                                                                               | AUT-83, AUT-88, AUT-89, AUT-90, AUT-91                 | AUT-82, AUT-84, AUT-85, AUT-92, AUT-94         | —       |
| Server code               | AUT-67, AUT-68                                                                  | AUT-133, AUT-66, AUT-70, AUT-73                        | AUT-69, AUT-71                                 | —       |
| Accessibility             | —                                                                               | AUT-75, AUT-78, AUT-116                                | AUT-76, AUT-77, AUT-79, AUT-80, AUT-81         | —       |
| Shared work               | —                                                                               | AUT-104, AUT-105, AUT-107, AUT-108                     | AUT-106                                        | —       |

### Gallery (65)

| Area                        | Updated                                                        | Partial at baseline                                                                                                                    | Missing at baseline                    | Waiting |
| --------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------- |
| Room safety                 | GAL-30, GAL-48, GAL-49, GAL-51, GAL-56, GAL-66                 | GAL-36, GAL-38, GAL-39, GAL-46, GAL-88                                                                                                 | —                                      | —       |
| Gallery and controller      | GAL-01, GAL-16, GAL-40, GAL-41, GAL-42, GAL-43, GAL-44, GAL-91 | GAL-08, GAL-12, GAL-18, GAL-19, GAL-22, GAL-24, GAL-25, GAL-27, GAL-29, GAL-32, GAL-34, GAL-35, GAL-50, GAL-53, GAL-54, GAL-81, GAL-82 | GAL-10, GAL-13, GAL-14, GAL-33         | —       |
| Stills and the landing page | GAL-09, GAL-26, GAL-76                                         | GAL-71, GAL-72                                                                                                                         | GAL-87                                 | —       |
| Releases and sessions       | GAL-58, GAL-59                                                 | GAL-61                                                                                                                                 | GAL-57                                 | —       |
| Signage                     | —                                                              | GAL-62, GAL-67, GAL-69                                                                                                                 | —                                      | —       |
| Foundations and tests       | GAL-03, GAL-31                                                 | GAL-05, GAL-06, GAL-78, GAL-80, GAL-84                                                                                                 | GAL-04, GAL-07, GAL-77, GAL-79, GAL-83 | —       |

### Operations (80)

| Area                                        | Updated                        | Partial at baseline                                    | Missing at baseline                                                                            | Waiting                                |
| ------------------------------------------- | ------------------------------ | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | -------------------------------------- |
| Operational safeguards                      | OPS-02                         | OPS-13, OPS-17, OPS-59, OPS-77                         | —                                                                                              | —                                      |
| Finding and fixing a screen                 | —                              | OPS-15, OPS-18, OPS-22, OPS-28, OPS-75                 | OPS-03, OPS-04, OPS-05, OPS-09, OPS-21, OPS-23, OPS-24, OPS-30, OPS-31                         | —                                      |
| Service recovery                            | OPS-52, OPS-53, OPS-54, OPS-55 | OPS-57                                                 | OPS-56, OPS-58, OPS-60, OPS-61, OPS-62, OPS-71                                                 | —                                      |
| Navigation, permissions, settings and audit | OPS-44, OPS-100                | OPS-40, OPS-41, OPS-42, OPS-72, OPS-73, OPS-76, OPS-82 | OPS-43, OPS-74                                                                                 | —                                      |
| Incidents and notifications                 | —                              | OPS-36, OPS-49                                         | OPS-32, OPS-33, OPS-34, OPS-35, OPS-37, OPS-38, OPS-39, OPS-45, OPS-46, OPS-47, OPS-48, OPS-50 | —                                      |
| Storage and processing                      | OPS-63, OPS-67, OPS-69         | OPS-68                                                 | OPS-64, OPS-65, OPS-70, OPS-91                                                                 | —                                      |
| Telemetry, gateways and tests               | —                              | OPS-80, OPS-81                                         | OPS-01, OPS-06, OPS-07, OPS-08, OPS-10, OPS-11, OPS-12, OPS-16, OPS-78, OPS-79                 | —                                      |
| Facility API v1                             | —                              | —                                                      | —                                                                                              | OPS-84, OPS-85, OPS-86, OPS-87, OPS-88 |

### Platform (66)

| Area                                      | Updated        | Partial at baseline                                                                                                                            | Missing at baseline                                    | Waiting |
| ----------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------- |
| Permissions                               | —              | PLT-08, PLT-11, PLT-14, PLT-15, PLT-41                                                                                                         | PLT-79                                                 | —       |
| People and invitations                    | —              | PLT-07, PLT-09, PLT-17, PLT-18, PLT-19, PLT-20                                                                                                 | PLT-05, PLT-16                                         | —       |
| Notifications, activity and collaboration | —              | PLT-35, PLT-37, PLT-61                                                                                                                         | PLT-21, PLT-30, PLT-31, PLT-32, PLT-33, PLT-34, PLT-36 | —       |
| Tokens and credentials                    | —              | PLT-27                                                                                                                                         | PLT-28, PLT-29                                         | —       |
| Data, audit and operations                | PLT-78, PLT-80 | PLT-62, PLT-64, PLT-65, PLT-67                                                                                                                 | PLT-63, PLT-74, PLT-75                                 | —       |
| Shell, design system and wording          | PLT-88         | PLT-39, PLT-40, PLT-42, PLT-45, PLT-46, PLT-47, PLT-48, PLT-49, PLT-51, PLT-54, PLT-56, PLT-57, PLT-60, PLT-76, PLT-77, PLT-83, PLT-85, PLT-86 | PLT-50, PLT-52, PLT-53, PLT-58, PLT-59                 | —       |
| Tests                                     | —              | —                                                                                                                                              | PLT-55, PLT-68, PLT-69, PLT-70, PLT-71, PLT-72         | —       |
