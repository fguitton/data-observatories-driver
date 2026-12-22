# Bus / Scope Topology (Current State)

## 1) Purpose

This document maps the current runtime flow for the realtime bus and scope system.

Primary files:

- `apps/web/src/routes/bus.ts` (WebSocket transport + dispatch)
- `apps/web/src/lib/busState.ts` (runtime state + fanout indices)
- `apps/web/src/server/bus/bus.handlers.ts` (message handlers)
- `apps/web/src/server/bus/bus.binding.ts` (bind/unbind + gallery state)
- `apps/web/src/server/bus/bus.peers.ts` (registration + scope transitions)
- `apps/web/src/server/bus/bus.authz.ts` (authz + rate limits)

## 2) What the Bus Does

The bus coordinates four realtime peer roles:

- `editor`
- `wall`
- `controller`
- `gallery`

Core responsibilities:

- maintain scope-local live layer state
- route JSON and binary websocket frames
- track wall bindings and binding source (`live` or `gallery`)
- fan out hydrate/binding/playback updates
- bridge Yjs text updates into scope layers
- run cleanup loops (autosave, stale-peer reaping)

## 3) Scope Model

A scope represents one editable slide revision:

- tuple: `(projectId, commitId, slideId)`
- label: `e:${projectId}:${commitId}:${slideId}`
- runtime key: interned numeric `ScopeId`

Related indexes:

- `scopedState: ScopeId -> ScopeState`
- `editorsByScope: ScopeId -> Set<editorPeer>`
- `wallBindings: wallId -> ScopeId`
- `scopeWatchers: ScopeId -> Set<wallId>`
- `wallPeersByScope: ScopeId -> Set<wallPeer>`
- `commitToScopeIds: commitId -> Set<ScopeId>`

Yjs uses a separate doc key:

- `${projectId}_${commitId}_${slideId}_${layerId}`

## 4) Runtime State Ownership (`busState.ts`)

HMR-persisted state includes:

- scope maps (`scopedState`, interning tables)
- peer registry (`peers`, `allEditors`, `allGalleries`, role-specific indexes)
- wall binding maps (`wallBindings`, `wallBindingSources`)
- playback state (`activeVideos`, playback command ordering)
- transient controller overlays (`controllerTransientByWallId`)
- timers (`scopeCleanupTimers`)
- liveness (`lastPingSeen`, peer counts)

## 5) Transport Ownership (`/bus`)

`apps/web/src/routes/bus.ts` wires websocket hooks:

- `open`: set binary mode and emit `server_hello`
- `message`: decode binary/JSON and dispatch
- `close`: unregister peer and run role-specific cleanup

Payload forms accepted:

- `ArrayBuffer` (binary fast path)
- `Buffer | Uint8Array` (JSON-vs-binary sniff)
- `string` (JSON)

## 6) Handshake and Registration

### 6.1 Handshake sequence

1. server emits `server_hello`
2. client sends `hello`
3. non-editor roles receive `hello_challenge`
4. client sends `hello_auth`
5. server sends `hello_authenticated` (or `auth_denied` / closes)

### 6.2 Role registration behavior

- `editor`
    - registered without initial scope during `hello`
    - joins scope via `switch_scope` (with permission checks)
    - receives hydrate + wall summaries (`wall_node_count`, `wall_binding_status`)
- `wall`
    - registered on wallId/position
    - receives hydrate for current binding (or empty)
    - triggers editor/gallery wall summary fanout
- `controller`
    - registered on wallId
    - receives `wall_binding_status`, hydrate, and `slides_updated` snapshot
- `gallery`
    - registered either globally or wall-scoped
    - receives `gallery_state` snapshot
    - participates in bind override approvals

### 6.3 Enrolling a new screen

1. Open `/wall?w=<display-address>&c=<column>&r=<row>` on the screen. Use HTTPS on the network. Each physical screen needs its own browser profile. Reloading the same profile preserves its identity.
2. In **Operations → Displays**, open the matching display and choose **Enrol devices**. The operator needs permission to manage devices. The scanner can be opened before the screen connects.
3. Scan the code. The last six characters of the device ID match the ones on the screen. On a connection failure, choose **Retry** next to the failed scan. Leave the scanner open to enrol more devices.
4. Look for the screen in the display’s connected list. A successful scan confirms assignment. If the screen remains on the code, reload it at its original address. An empty display can be connected with nothing playing.

Pending devices receive `device_enrollment` after proving possession of their key. The QR contains the device ID and its signature. New wall codes also include a display address to catch operator mistakes. This hint grants no authority. The gateway reads the device type and key from the database, verifies the signature and assigns only a pending, unassigned device. Existing codes without the address remain supported.

After assignment the gateway requests a reload. If the socket was disconnected, the next successful wall hydrate or controller binding clears the code. A wall opened at a different address is rejected. Check the address before replacing any browser identity.

## 7) Authorization and Rate Limits

Authorization is centralized in `isWsMessageAuthorized(...)`:

- editor mutations require cached `canEdit`
- viewer actions require `canView` or device/portal actor depending on role
- `bind_override_decision`, and a Gallery's `bind_wall`, `unbind_wall` and `reboot`, must name the Gallery's own wall: the wall an enrolled device is assigned to, or the wall an administrator's Gallery is opened for (`galleryMayActOnWall`). No role acts on another wall (PLT-82)
- `withdraw_bind_request` requires an editor peer, and only withdraws that connection's own request; a withdrawal or disconnect that arrives while the request is still being checked marks it, so the room is never asked and nothing is bound
- `bind_wall` comes from controllers and Galleries only; Studio, administrators included, asks through `request_bind_wall`. `unbind_wall`/`reboot` are role-gated; a Studio connection, an administrator's included, may end only the wall it is bound to, and an administrator stops another wall's presentation through the confirmed, audited stop (decision 102); a Gallery's or a standalone controller's `unbind_wall` (_Hold to end_) and `reboot` (_Refresh screens_) must name its own wall (`mayActOnOwnWall`), and `reboot` reloads every screen of that wall across gateways, never another wall (decisions 94 and 98). A Gallery's embedded controller, on a portal grant, sends neither

Rate limiting:

- handshake messages (`hello`, `hello_auth`) are IP-scoped
- mutation messages are peer-scoped with strike tracking
- binary `SPATIAL_MOVE` has explicit auth checks before relay

## 8) Binding Modes and Lifecycle

Binding source is tracked as:

- `live` (editor/controller initiated flow)
- `gallery` (gallery initiated flow)

### 8.1 Bind flow (`performLiveBind`)

1. validate wall + commit/project + slide
2. resolve/ensure scope and seed from DB if needed
3. `bindWall(wallId, scopeId, source)`
4. notify controllers and hydrate wall peers
5. push controller slide snapshot
6. persist wall binding fields in DB (`bound*`, `boundSource`)
7. broadcast binding updates to editors and galleries

Screens leaving never release a binding. A wall whose screens reload or lose power keeps its presentation and shows it again when they reconnect (GAL-56). A Gallery presentation ends only when someone ends it; a live binding ends when its editors leave.

### 8.2 Room approval (`request_bind_wall`, and a Gallery's `bind_wall`)

One policy, `requiresRoomApproval` (`server/bus/bus.approval.ts`, GAL-47), decides every route to a busy wall:

- **direct**: the wall is idle, the requester already holds it (its own live session, or the Gallery that started the presentation), or no Gallery of the wall is in the room on any gateway. Studio then hears `bind_override_result` with `no_gallery` and says "No Gallery in the room. You go live directly"; nothing waits for a timeout
- **approve-in-room**: someone else holds the wall and a Gallery of it is in the room. A Gallery counts as in the room while connected and for `GALLERY_RECONNECT_GRACE_MS` (15 s, `server/bus/bus.takeover.ts`) after the last one leaves, so a kiosk reload or a network blip is still asked; each gateway reports such walls in its cluster presence. A Gallery that joins while its room is asked is prompted with the time left. Unknown or incomplete presence from any gateway counts as a Gallery present (GAL-48). A second Gallery of the same wall asks the Gallery presenting there (flow review #12); with no other Gallery in the room, it is the room and binds directly
- **approve-by-operator**: a signage loop targets the wall (GAL-66, OPS-89). Studio and the Gallery both wait, up to 30 minutes, for an operator in Operations → Signage (decision 112). No role, and no absent Gallery, skips it. Only that approval leases the wall away from the loop: the binding check refuses any other bind with `signage_owned`, and the planner leaves an approved `live` or `gallery` binding until it ends

Steps:

1. the requester sends `request_bind_wall` (Studio) or `bind_wall` (Gallery) with a `requestId`
2. a direct route binds at once and answers `bind_override_result` (`not_required`, or `no_gallery` with nobody to ask) or `bind_wall_result`
3. every waiting request, the room's or an operator's, is stored on the wall document (`takeoverRequest`, GAL-48) with its expiry, the binding revision it was asked about and where its requester waits (gateway and connection). A newer request replaces it. A room request is stored only while the wall's binding is still the revision the requester checked; otherwise the requester hears `invalid` and nobody is asked
4. a room request sends `bind_override_requested` to the wall's Galleries on every gateway (relayed as `takeover`), never to a requesting Gallery, and `bind_override_pending` (`remainingMs`, `approver: 'room'`) to the requester; it lapses after `BIND_OVERRIDE_TIMEOUT_MS` (20 s). A Gallery that joins while it waits is prompted from the wall document
5. an operator request is listed under **Operations → Signage → Takeover requests**; the requester gets `bind_override_pending` with `approver: 'operator'` and the loop's name. It lapses after `OPERATOR_TAKEOVER_TIMEOUT_MS` (30 minutes, decision 24); the loop keeps playing and nothing shows in any room
6. every gateway arms the lapse of each request it hears of, and at startup of each request still waiting, so a request lapses on time when the gateway that took it has restarted. The first gateway to end a request in the database tells everyone
7. a Gallery answers with `bind_override_decision`, and an operator through `$decideSignageTakeover`, on any gateway. Each request accepts only its own approver's answer, once, and the Gallery that asked cannot answer it. A no ends it there; a yes is carried out by the gateway where the requester waits (relayed as `takeover_grant`), which binds over the revision the room was asked about. A yes for a requester whose gateway is gone ends the request as `withdrawn`, and the operator is told it has ended
8. the requester may send `withdraw_bind_request` (_Cancel_); leaving withdraws too, but a gateway's rolling restart does not
9. Studio still waiting after its connection comes back sends `resume_bind_request`: the request waits on its new connection with the time left, or Studio hears how it ended meanwhile (a request replaced meanwhile ended as `withdrawn`)
10. how a request ended, `bind_override_result`, reaches the requester and, for a room request, the wall's Galleries on every gateway (relayed as `takeover_result`); operator results reach only the requester

### 8.3 Unbind paths

- explicit `unbind_wall` message
- last-editor-leaves-scope auto-unbind for `live` bindings
- admin/server flows calling shared unbind logic

Unbind fanout includes hydrate-empty to walls/controllers and binding broadcasts to editors/galleries.

## 9) Layer and Fanout Semantics

### 9.1 Persistent layers

- `upsert_layer`/`delete_layer` mutate `scopedState.layers`
- marks scope dirty and invalidates hydrate cache
- fanout to scope peers

### 9.2 Controller transient overlays

`origin: 'controller:add_line_layer'` writes to per-wall transient store:

- no DB persistence
- no editor fanout
- only wall peers + sibling controllers for same wall
- merged into wall hydrate payload by `numericId`

### 9.3 Yjs-driven text updates

- `process.__YJS_UPSERT_LAYER__` upserts text layer into scope
- marks dirty + invalidates cache
- emits `upsert_layer` with `origin:'yjs:sync'`

## 10) Video Sync Model

Command handlers:

- `video_play`
- `video_pause`
- `video_seek`

Behavior:

- anti-reorder gate via issued timestamp (`shouldApplyPlaybackCommand`)
- authoritative playback state stored in scope layer
- immediate sync frames to relevant walls on command
- periodic VSYNC loop (`500ms`) emits binary `VIDEO_SYNC` batches

## 11) Background Loops and Process Bridges

Intervals in `/bus`:

- video VSYNC loop: `500ms`
- autosave dirty scopes: `30s`
- stale peer reaper: `10s`

Process bridges:

- `__BROADCAST_EDITORS__`
- `__BROADCAST_ASSET_ADDED__`
- `__BROADCAST_WALL_BINDING_CHANGED__`
- `__BROADCAST_PROJECTS_CHANGED__`
- `__REBOOT_WALL__`
- `__IDENTIFY_WALL__`
- `__REBOOT_DEVICE__`
- `__DISCONNECT_DEVICE__`
- `__BUS_RECOMPUTE_AUTH_CONTEXT__`
- `__YJS_UPSERT_LAYER__`

## 12) YJS Co-Bus Integration

Yjs route: `apps/web/src/routes/yjs.$.ts`

Responsibilities:

- per-doc CRDT sync + awareness relay
- persist Yjs binary state to `ydocs`
- convert Yjs -> HTML via Lexical
- bridge text updates back into `/bus`

Flow summary:

1. Yjs peer sends doc updates
2. shared doc marked dirty
3. periodic flush persists `ydocs`
4. flush computes HTML
5. bridge calls `__YJS_UPSERT_LAYER__`
6. `/bus` updates scope layer and fans out

## 13) Operational Constraints

- bus state is process-local; multi-worker deployments need sticky routing or shared infra for strong consistency
- some flows fan out realtime updates before DB writes complete (eventual DB convergence)
- numeric layer IDs are scope-local in intent; global registries must include scope context to avoid collisions

## 14) Mental Model

- editors operate in scope space
- walls are bound to scopes
- controllers and galleries operate through wall binding context
- Yjs is a specialized text co-bus that converges back into scope state through the bridge
