# Presentation stills

A capture uses the same WallSurface and WallEngine projection as a display. The offline engine never creates a BusClient, registers a screen, requests a wall binding or starts playback. Each tile uses its real viewport. A still represents a cold mount of the selected slide, not a recording of earlier navigation or controller activity.

## Running the renderer

The web image includes a separate Vite build under `.output/capture`. From apps/web run `bun run capture:build` for local development and rebuild after wall UI changes. The worker opens a private synthetic origin in headless Chromium. No HTTP listener, user cookies, production RPC or wall enrolment is involved. A fresh context receives only a manifest of browser programs, permitted assets and presentation state. External pages and live map providers are not fetched. Run as a non-root user with Chromium sandbox support. If a host refuses the sandbox, change host policy or choose a different worker host. Never add --no-sandbox.

## Timing and memory

Up to two native tiles render concurrently. The browser takes one screenshot per tile after fonts, images, video seeks, local map frames and SDK readiness. All tiles share a frozen clock, two seconds after mount. Programs can register asynchronous loading with waitUntilReady during setup. Code that uses unmanaged randomness, browser-specific GPU features or external content may differ or fail. A slide that cannot be captured keeps its labelled layout fallback. Sharp scales tiles as they finish to a wall panorama within 4096 × 2160 and a thumbnail within 640 × 480. Portrait layouts keep their aspect ratio.

## Backend contract

1. To allow the public portion of a completed production backend checkpoint to appear in stored previews, return `{ public: displayData, preview: true }` from the backend. This is explicit because a Gallery still can outlive a wall session. The latest matching project, release artifact and slide checkpoint from the last 30 days is eligible, even after lease expiry. Old checkpoints without provenance are ignored. No separate copy of private state is stored.
2. To supply a representative sample, commit `assets/preview.json` (up to 256 KiB of JSON). Its value becomes the SDK public state. Never include confidential data.
3. Otherwise, for projects with a backend, run a single cold start with an empty temporary store and no commands or provider inputs. Services may supply opted-in public results of the same source and contract, otherwise they also cold start. The normal guest isolation and capacity limits apply. All changes are discarded. Tasks, controller calls and navigation are disabled.

The same frozen public state is sent to all tiles through publicState and subscriptions. One startup invocation cannot reproduce an arbitrary sequence of events. Add a sample if the simulation needs historical input. Private checkpoint fields, server code and provider secrets are never sent to Chromium.

## Deployment and recovery

The gateway supervises one capture loop per enabled host. Playwright launches a separate sandboxed browser per job. The web image runs the worker automatically when the capture build exists. Set VIZZY_CAPTURE_WORKER=0 on gateways without capacity or 1 on a selected host to require the build and surface missing files. In development the same process starts it when .output/capture exists. No additional broker, web port, image or privileged service is needed.

For a dedicated host, run the same web image with VIZZY_CAPTURE_WORKER=only and disable capture on the other gateways with VIZZY_CAPTURE_WORKER=0. Do not expose a web port or register the worker with the load balancer. Supply the installation's Mongo and storage settings, media access and execution supervisor socket as for Web. Start it after the installation upgrade. This role only reads the installation and storage guards and stops on a mismatch. Set CPU, memory and process limits on this container separately. In apps/web, use bun run capture:build then bun run capture:worker to run the same standalone role locally.

MongoDB stores schema 1 versionCaptures and expiring captureWorkers records. Claims use Mongo time, a one-minute renewable lease and a unique attempt fence. A crashed job restarts from its first tile. Three failed attempts require operator retry. The manifest only becomes ready after both content-addressed WebP objects are stored in the project's existing S3 or local Mongo workspace store. A ready manifest never changes on a retry or a new release. Keep these collections and objects together in backups. Older installations need no offline migration. Capture runs asynchronously and missing stills do not block saving or publishing.

## Finding previews

History and Compare load thumbnails with the existing version permission check. Gallery controllers and signage show the published slide at its original aspect ratio. Card artwork stays under author control. GET /api/still takes project and commit. Omit slide for the first slide in presentation order. Set full=1 for the larger panorama. The Gallery feed provides stillUrl on published stages. It checks the current publication and caller on every request, returns private no-store WebP, 204 while absent or 404 for unavailable releases. Responses can include X-Vizzy-Data-Source and X-Vizzy-Data-Time (epoch milliseconds). Published projects are queued at worker startup, with the opening slide first. Older saved versions can be queued by opening their figures.

Operations → Capacity shows workers, outstanding jobs, recent duration and failures. A user with processing.manage can retry a failed capture after correcting missing data or browser availability. Successful historical images cannot be replaced through Retry. Refresh published previews requeues only the current published manifests. During refresh the previous successful image remains available.

## Verification

From apps/web run `bun run capture:build` followed by `bun tools/capture-check.ts`. To verify the dedicated role, build with `bun tools/build-capture-worker.mjs`, set LIBRARY_TEST_MONGO to a disposable loopback replica set and run `bun --no-env-file tools/capture-worker-check.ts --standalone`. Omit --standalone to check the integrated loop. The test creates and drops its own database and exercises the local workspace store. The optional --disposable-s3 flag accepts a temporary SeaweedFS instance on 127.0.0.1 with a capture-test bucket. Discard the whole instance after the test. Run `bun test src/server/capture/queue.test.ts` with the same test URI for takeover and retry.

The 64-tile composition test uses synthetic tile pixels. It does not estimate browser throughput. Browser tests use a dual display. Qualify the target container sandbox, codecs, GPU, maps and physical projection in staging. A historical version lacking stored stage dimensions uses the layout when first queued. Offline map tiles require MAP_TILE_ARCHIVE. External glyphs, sprites, embeds and remote providers remain unavailable to the renderer.
