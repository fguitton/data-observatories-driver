# Playback timing and animation

One server epoch gives the wall a common time coordinate. Each renderer needs a different way to use that time. This document distinguishes shipped behaviour from proposed work.

## What ships

The bus exchanges four timestamps. Wall, controller and editor estimate offset from the lowest-delay valid observation of the last ten seconds when each sample arrives. They discard impossible delays and round trips over two seconds. Reconnecting keeps the last offset until the next valid sample. Sampling starts on authenticated readiness. A wall takes four initial samples 250 ms apart, then samples every two seconds. Half the best round trip is a delay estimate only. A stale or missing sample reports infinite uncertainty. Gateway host clocks must agree. This protocol cannot compensate for asymmetric network paths or guarantee physical refresh synchronisation.

Wall and controller hosts send the estimate on the frame's private port independently of public state. The SDK exposes serverNow() in milliseconds and re-evaluates pending timed cues. Studio's procedural background still samples the editor clock at capture. Wall procedural backgrounds continuously sample the wall clock. The static programmable canvas capture does not play animation.

Studio and wall video use one target position. Add nonnegative elapsed server time to the media anchor. Wrap looping video and clamp finite non-looping video. Use the shortest distance around a loop. Round the absolute drift to milliseconds. Keep normal speed through 20 ms. Adjust speed by 2.5% through 35 ms and 5% beyond that, slowing a screen that is ahead and speeding up one that is behind. Seek in either direction above 500 ms. Avoid overlapping seeks and invalidate callbacks when playback is superseded. These are starting thresholds for measurement. Browser currentTime is a media clock, not a measurement of photons reaching the viewer.

A play command schedules a future anchor using the gateway's local fanout and congestion estimate. Other gateways may have different loads. A scheduled start has no guarantee that every decoder is ready. Today there is no all-screen barrier. Decoding, buffering, compositor delays, different refresh rates, and host clock jumps can still cause discontinuities.

On each live wall client, one visible looping video of at least one second can use a second muted player. Up to one second before the shared loop boundary (half a loop for short clips), it prepares the opening frame. The first animation frame at the boundary switches players if the standby is ready, then resumes normal drift correction. The previous player is reused on the next pass. A seek invalidates an outdated boundary. After a stall of 100 ms or more the client skips a stale swap and can restart an ended player at the current phase.

This costs extra decoder memory and may trigger an additional media request per screen. The browser controls buffering. Other clips and screens without a ready standby keep native looping. Pausing, moving out of view or removing the layer releases the spare. Studio and static captures keep their existing player. Initial startup, a saturated decoder and screen refresh differences can still produce seams. Check the [wall timing probe](WALL_LOAD.md#movement-delivery-experiment) before drawing conclusions from the playhead alone.

The patterned wall background worker samples the colour wash on a grid of up to 160 × 90 points per panel with a one-sample overlap at each edge. It draws the glyphs at panel resolution. At normal speed it prepares 12 frames per second, scaling between 4 and 30 with the speed setting. Waves and particles target 30. A zero speed freezes the image. Clients without a working canvas worker use a slower full-resolution fallback.

## Choosing an animation model

| Content                  | Time authority                                    | What each screen does                                                                | Coverage                                                               |
| ------------------------ | ------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Video                    | Server play, pause and seek anchors               | Decode locally and correct drift                                                     | Implemented, physical skew unmeasured                                  |
| Procedural backgrounds   | Shared epoch and matching parameters              | Evaluate the same function in wall coordinates                                       | Implemented, Studio captures a still                                   |
| Micro-LOD camera         | Timestamped navigation cues                       | Evaluate the tour path and apply the tile projection and viewer eye transform        | Implemented, late joins during interrupted moves need a full segment   |
| Bitcoin force layout     | One backend simulation owner per wall             | Buffer neighbouring timestamped snapshots and interpolate positions by stable ID     | Live transaction motion implemented. Address graph parity remains open |
| Animated text and shapes | Server-anchored keyframes                         | Evaluate position, opacity and easing at shared time with one wall coordinate system | Implemented                                                            |
| Animated GIF and APNG    | Explicit frame durations and a shared start epoch | Decode a timed derivative or choose a composited frame by loop phase                 | Bounded client decoding implemented. Native fallback is unsynchronised |

A server tick is useful when the next state depends on previous state, external input or a simulation. Predictable text fades, camera curves and procedural motion require only a timed description. Store keyframes with the presentation revision, keep play and pause anchors in live state and exclude per-frame values from undo. For interrupted moves, publish the sampled start and target, timestamp, duration, easing and sequence together. A late join can then evaluate the segment without replaying older cues.

For simulation snapshots, retain an ordered buffer for one release and generation. Choose a shared interpolation delay measured from delivery jitter. Drop stale samples, hold on gaps and resume at a known checkpoint. Linear interpolation from the last local frame accumulates differences between screens. Interpolate between the same pair of timestamped samples instead. Keep the original Bitcoin layout implementation in its own repository.

For animated image ingestion, preserve the original and inspect the frames before choosing a derivative. Opaque, long sequences can use the video pipeline. Alpha, variable delays, disposal, partial frames and finite loops require an explicitly timed representation that preserves those properties. Bound decoded memory and frame count before producing derivatives. Test transparent edges and loop seams. Until implemented, use a prepared video for opaque content that must remain in sync.

## Authoring and media support

Select a text or shape layer in Parameters, expand Animation and choose **Add entrance**. Define up to 32 increasing keyframes in milliseconds from slide entry. The first starts at zero. Set horizontal and vertical offsets in wall pixels, relative rotation and absolute opacity. Choose smooth interpolation or linear interpolation and optionally loop. The scrubber previews a sample at one tenth scale. The wall evaluates the track before culling. Without a server navigation anchor the authored object stays at its resting position. A still thumbnail does not advance a track.

For ordinary images, GIF and .apng files default to timed playback. For APNG stored as .png, enable **Synchronise GIF or animated PNG** in Parameters. In a secure browser supporting ImageDecoder, the wall composites frames using their durations, alpha and repetition count. Same-origin inputs up to 16 MiB, 240 frames and 64 MiB of decoded pixel data per layer are supported. Larger inputs, legacy launches without navigation timing, unsupported formats and browsers without WebCodecs fall back to native playback without timing guarantees. Use video for extended opaque sequences. These limits are per layer. Large numbers of simultaneous animations still need profiling. No timed derivative is generated at upload.

## Acceptance still required

1. Record each gateway's clock offset, sampled round-trip time, anchor, readiness, presented frame timestamp, buffering events and corrections per screen. Compare simultaneous samples by wall, layer, release and launch.
2. Use a visible frame counter spanning two adjacent panels. Exercise cold cache, a late join, rapid pause and replay, seek near the loop seam, a slow decoder, and a gateway restart. Record skew percentiles, stalls and seek frequency separately.
3. Repeat with mixed GPU speeds and independent hosts. Compare observed skew against one display interval. Measure the physical seam with a common high-speed camera before claiming frame lock.
4. Keep playback running for healthy screens when one is unavailable. Evaluate a bounded readiness window for scheduled starts and resynchronise late screens at the current phase.

## Running a timing check

1. Open **Operations → Walls** with permission to manage walls. Select a running wall. Administrators who want a file should check **Save session for export** before starting. Check **Also show timing on the wall** only if the room should see the overlay. Choose **Collect timing for 5 minutes**.
2. Wait for the reporting count to settle. The map follows physical screen order, numbered from the top left. Select a tile to locate its row. An exclamation mark flags a recent p95 frame gap of at least 30 ms, late moves, missed handoffs or buffering. This is a triage aid, particularly at 60 Hz. A 30 Hz screen normally exceeds that threshold.
3. Order the table by longest frame gap, longest move delay or largest video drift. Scroll horizontally for video and movement details. The latest frame p95 covers about two seconds. Peak gap and the largest movement and decoded video timing errors persist across refreshes within a continuous probe. A reconnect can reset those readings. Video drift estimates compare frame media timestamps with the server anchor at the expected display time. Browser support and timestamp accuracy vary. Dropped frames come from each mounted player's browser counters. Loop counts belong to the current prepared player.
4. Waiting means a connected screen has yet to report. Stale means its last report is over seven seconds old. Unknown means the gateways have incomplete presence information. Duplicate positions use the newest sample. Review results before choosing **Stop timing** or reaching the five-minute limit.

The playhead appears when one video is visible. Screens sample at different instants, so comparing their raw playheads can exaggerate a seam. Use the estimated drift for comparison. A dash means there was no applicable measurement. Filtered bytes, misses and ghosts describe a simulated movement filter. The gateway still broadcasts the full movement stream.

Collection, recording and the wall overlay are off by default. Ordinary live checks persist only the launch-scoped grant and audit trail. A screen renews its lease through the existing clock channel. It sends one 109-byte binary sample approximately every two seconds over its authenticated socket, about 3.5 kB/s across 64 screens before transport overhead. The gateway supplies the screen identity, retains its latest sample in memory and shares it through the cluster presence messages. The operator view polls every two seconds while active. Only the current grant's samples appear live. A changed launch, expiry or loss of the clock connection ends measurement. Deploy the updated gateways and reload the screens before testing. Older clients cannot report centrally.

### Export a recording

An administrator can start a saved run, close the page and return to the same wall. Each receiving gateway saves its samples independently of the admin browser. Let the five minutes finish or choose **Stop timing**. After a few seconds, select the run under **Saved timing sessions** and choose **Download timing JSON**. If the presentation ended before the timer, the file may only become available at the scheduled end. Download it within 24 hours. To share a run, attach the JSON and note what you were doing when you saw a problem. The filename includes the wall address and UTC start time.

The version 1 file contains the build identifier, start and end times, the Operations layout at collection start, per-position coverage and a time-ordered `samples` array. The `fields` array gives the column names for each sample. Times are Unix milliseconds at gateway receipt. Positions use zero-based columns and rows. Gateway and connection numbers are local to the file. Configured layouts take precedence. With no template, observed coordinates supply the grid and the Operations default pixel size is an estimate. Every received position is included even if it falls outside the starting grid.

Each row summarises about two seconds of playback. Frame gaps, video drift, playhead and load durations are in milliseconds. Use the per-screen first and last samples, counts and maximum interval between reports to spot gaps. Disconnected screens, clock loss and failed or unfinished writes can leave holes. The file preserves those gaps. The `lost` count covers write failures the gateway could record. A zero count cannot rule out missing telemetry. The recording contains no per-frame images, user credentials or presentation content.

MongoDB stores opted-in runs in `wallTimingSessions` and short batches in `wallTimingBatches`. Expiry is enforced when reading, with TTL indexes for subsequent removal. Each run expires 24 hours after its scheduled end. An installation needs no new service or environment variable. Starting a saved run requires permission to initialise the indexes.

## Wall animation benchmark

Settled text and shape tracks use the Web Animations API for transform and opacity. Keyframes share the slide epoch, with correction when the estimated timeline moves by more than 5 ms. The wall still computes bounds for culling. During a drag, the renderer samples the incoming transforms directly, then rejoins the original timeline. Static captures and unsupported browsers use the sampled renderer.

Run `bun apps/web/tools/wall-animation-bench.ts` from the repository root with Playwright Chromium installed. An optional first argument selects a Chromium executable. The benchmark compares inline writes, a paused CSS animation driven by a shared delay property and native timeline keyframes at 8 and 64 layers on **one** Full HD viewport. Compare script, style and total task milliseconds per frame. The separate stall check counts distinct compositor images during the middle 400 ms of a deliberate 500 ms main-thread stall. A null count means the capture did not establish motion before the stall. These synthetic measurements exclude transport, culling, media decoding and physical scanout.

## Optional wall overlay

The label shows tile coordinates, a common 60 Hz reference number, recent animation frame intervals and local video positions. The reference is a time ruler, not a decoded frame counter. For a disposable two-panel lab run `bun apps/web/tools/timing-lab.ts` with Playwright Chromium installed. Set BROWSER_CHANNEL to msedge for Edge. One panel joins late and renders at a lower rate. The harness compares last rendered curve positions at the same observation instant. Reported pose skew excludes display scanout.

## Decoded frame drift

Run `bun --no-env-file apps/web/tools/playback-drift.ts` at the repository root with Playwright Chromium installed. Two processes decode the seeded looping WebM. Their local clocks differ by 440 ms. One joins 850 ms late, receives jittered clock replies, misses samples and experiences an 800 ms pause. Each browser uses Vizzy's playback clock and correction code.

Clock observations run independently of the wall-style video frame callback. For each decoded frame the test subtracts its expected display time relative to a common anchor from its media timestamp and wraps at the loop boundary. It reports absolute errors per browser and differences between nearest frames within 100 ms, before the stall and after recovery. The 180 ms p95 limit and minimum frame count are regression checks. The test counts out-of-order display estimates. It also samples the browser playhead on animation frames and compares the nearest observations within 35 ms. The anchor series includes playhead errors from both browsers. Report the actual distribution including the maximum. Common host time, simulated clock messages and local media cannot measure panel scanout, GPU synchronisation or network video buffering.

In the December 2026 single-host rehearsal, Linux Chromium reported pairwise p95 of 20.3 ms before the stall and 133.7 ms after recovery, with a post-recovery peak of 160.7 ms. Windows Chromium reported 16.6 ms p95 in both windows and a post-recovery peak of 121.5 ms. Each result is one sample under different host loads. Passing this coarse check can still leave several frames of visible disagreement. Capture a distribution over repeated runs with real playback and display hardware before choosing a wall tolerance.

### Comparing the correction methods

Five alternating Linux Chromium runs per method used the same fixture and revised harness. The table shows the median of the five post-stall p95 measurements, in milliseconds.

| Measurement                                | Previous correction | Stepped correction |
| ------------------------------------------ | ------------------: | -----------------: |
| Difference between playheads               |                11.0 |                3.3 |
| Absolute playhead error against the anchor |                87.1 |               67.8 |
| Difference between frame display estimates |                16.7 |               16.7 |

The highest run-level p95 for frame display estimates increased from 50.4 to 122.8 ms. Chromium sometimes returned non-monotonic expected display times. The playhead improvements did not establish an improvement in the worst visible seam. Keep the frame results alongside the playhead figures and verify on real panels. The earlier rehearsal used a different sampling loop and cannot serve as a direct baseline.

## Frame selection and seam regression

Wall video prepares the requested media position during the server's start lead time. The browser continues selecting native video frames. In addition to playhead correction, the wall checks decoded media timestamps against the server target projected to the browser's expected display time. Three consecutive valid frames more than 500 ms off target trigger a corrective seek with a two-second cooldown. Invalid, stale, backwards and out-of-range timestamp estimates break the streak. A seek in progress suppresses further corrections. The threshold is deliberately conservative and cannot correct a one-frame seam.

Wall transforms, authored keyframes and timed GIF/APNG playback sample the server epoch at the browser animation timestamp. Finite image sequences stop scheduling once complete. Procedural backgrounds keep their redraw budget and compute the current time bucket from the common server epoch. A late mount skips directly to that bucket. Programmable components can use [onPresentationFrame](../packages/sdk/README.md#synchronised-motion). Independent projects opt into the new API when adopting SDK 0.8.0. No diagnostic layer is enabled by this change.

Run from the repository root with the Playwright Chromium binary installed.

```sh
bun --no-env-file apps/web/tools/playback-drift.ts
bun --no-env-file apps/web/tools/playback-drift.ts --buffered
bun --no-env-file apps/web/tools/animated-media.ts
```

The first two commands launch independent Chromium processes with different clock offsets, asymmetric sampling delay, a late join, a gap in clock samples and an 800 ms playback stall. Each page samples an identical eight-pixel-wide central strip into a 32-row canvas. A comparison pairs each right sample with the nearest left sample in the same observation window within 10 ms. It reports exact strip equality, playhead differences and frame display estimates. Sampling must cover moving content. At least half the post-stall pairs must agree and each timing p95 must remain below 180 ms. These broad failure thresholds catch gross regressions only. Pixel readback changes the load on the decoder and compositor.

In the initial three-run Linux comparison the post-stall native overlap counts were 239, 228 and 214 matches out of 240. A lab-only 120 ms decoded frame queue produced 214, 209 and 185. It also incurred an extra canvas copy. The native path remains the default. These small samples used the first frame within the time window. The current regression pairs the nearest sample. Record the sampling method when comparing results.

The [combined handover drill](CLUSTER_STAGING.md#rehearse-a-gateway-retirement) replaces synthetic clock replies with two real gateway connections. A rehearsal with an active collaborative edit measured 221 of 240 matching post-stall samples, 2.93 ms p95 playhead difference and 16.5 ms p95 estimated frame difference. Physical panel scanout remains unmeasured. Follow the [wall capture procedure](WALL_LOAD.md) before drawing conclusions about visible tearing.

### Reading a seam failure

Each native sample draws a single `VideoFrame` and records its media presentation timestamp (PTS) in microseconds. Buffered samples use the timestamp of the frame last drawn on the canvas. The probe compares all RGBA bytes. This changes the sampling path from earlier hash-based runs. It measures decoded images available to JavaScript before display scanout.

- `samePtsMismatch` counts unequal strips with the same media timestamp. Check `maxSamePtsChannelDelta` on a 0–255 scale before attributing the failure to motion.
- `differentPtsMismatch` counts unequal strips with different media timestamps. The median and maximum gaps use the shortest distance around the loop. Repeated identical images at different timestamps still count as equal.
- `tightMismatch` and `tightPairs` restrict the comparison to samples within 2 ms of one another. A mismatch here can survive close sampling even when the playheads agree.
- `commonPts` counts distinct timestamps seen on both sides regardless of wall time. `divergentPts` counts those with multiple strip values, including repeated draws on the same side.

To check a constant-rate source, generate a short local control from the repository root. Keep the clip outside Git.

```sh
ffmpeg -f lavfi -i testsrc2=size=640x360:rate=30 -t 3 -pix_fmt yuv420p -an -c:v libvpx -b:v 2M -g 30 /tmp/vizzy-control.webm
bun --no-env-file apps/web/tools/playback-drift.ts --webm=/tmp/vizzy-control.webm
```

In one Linux Chromium run after the stall, the native wave clip matched 231/239 pairs. All pairs were within 2 ms. Seven unequal pairs had different PTS (44 ms median gap) and one had a maximum difference of one channel level at equal PTS. The buffered experiment matched 170/240. Two additional native runs during a concurrent build fell to 18/138 and 7/124. Record host load and sample coverage alongside the results.

The 30 fps control reproduced the failure in three of four post-stall windows (57/239, 56/222, 124/239 and 75/201 matches). All 589 unequal pairs showed different media timestamps. Median gaps were 33–34 ms. In the first run the playhead difference was only 8.52 ms at p95, yet the two processes drew different frames in 182 pairs sampled within 2 ms. A small playhead error alone cannot certify a seamless join.

## Deterministic frame selection experiment

This is a lab player in [playback-scheduled.ts](../apps/web/tools/playback-scheduled.ts). Production uses native playback. New FFmpeg jobs now encode H.264 at 60 fps with a 15-frame GOP and no B-frames. See [re-encoding a project video](WORKSPACE_MEDIA.md#re-encoding-a-project-video). Use small, local, silent VP8 WebM or H.264 MP4 fixtures that begin with a keyframe at time zero. The benchmark needs FFmpeg on PATH or `FFMPEG_PATH`, Bun and a Playwright Chromium build with the selected codec. The ordinary drift check still runs without FFmpeg.

Both modes receive the same bytes and timing scenario. The test uses an intercepted localhost page for WebCodecs. FFmpeg copies the compressed packets and supplies presentation timestamps (PTS) and lengths through framecrc. The lab holds all encoded bytes in memory. It uses no additional server, streaming transport or new npm dependency.

1. At each refresh the scheduled player converts the estimated server time to elapsed microseconds from the presentation anchor. It selects the last PTS due in this loop, including on variable-rate media.
2. WebCodecs receives packets in decode order up to 200 ms ahead. The queue counts outstanding packets plus ready frames and limits them to 12 slots or 48 MiB estimated as RGBA, whichever permits fewer slots. This excludes decoder internals, encoded bytes and canvas memory.
3. A canvas presents only the selected frame. A missed deadline holds the last picture and discards obsolete frames. A simulated stall resets the decoder. Resume starts at the preceding keyframe and decodes forward.
4. The harness compares each sampled image to the source PTS due on the unshifted host timeline, allowing one microsecond for time-base rounding. `Deadline` reports misses per observed sample in the four-second recovery window. `recoveryMs` measures time from the actual resume request to the first correct PTS. A single correct frame does not establish sustained recovery. `taskMs` measures Chromium main-thread task duration including the probe. Decoder threads, total memory and GPU load require separate profiling. The scheduled player has no native playhead, so its frame timings describe canvas changes.

### Reproduction

Run from the repository root under Bash. The fixture starts at 30 fps, so the production-style 60 fps encode includes duplicate images. Reversing player order on repeat helps expose sensitivity to host load. Each command retains the seam and timing gates, so a failing run can still supply useful diagnostics.

```bash
dir=$(mktemp -d)
ffmpeg -f lavfi -i testsrc2=size=640x360:rate=30 -t 3 -pix_fmt yuv420p -an -c:v libvpx -b:v 2M -g 30 "$dir/source.webm"
for profile in "60 60 3" "60 15 3" "60 15 0" "30 8 0"; do
    read -r fps gop bframes <<< "$profile"
    clip="$dir/$fps-$gop-$bframes.mp4"
    ffmpeg -i "$dir/source.webm" -threads 2 -c:v libx264 -preset fast -crf 22 \
        -r "$fps" -g "$gop" -keyint_min "$gop" -sc_threshold 0 -bf "$bframes" \
        -an -movflags +faststart "$clip"
    for mode in native scheduled; do
        bun --no-env-file apps/web/tools/playback-drift.ts --"$mode" --clip="$clip"
    done
done
```

### Local results

Two passes under Linux Chromium on a shared development host with variable CPU contention. The clips, offsets, late join, network delay sequence, observation gap and stall schedule were identical. Each mode ran separately. Sampling coverage and actual interruption duration vary under load. The first pass used exact timestamp comparison for deadlines. The repeat allowed one microsecond for rounding. The seam test compared exact bytes in both passes.

| fps / keyframe interval in frames / max B-frames |  Bytes | Native equal pairs, runs 1 and 2 | Scheduled equal pairs, runs 1 and 2 | Scheduled first recovery, ms |
| ------------------------------------------------ | -----: | -------------------------------- | ----------------------------------- | ---------------------------- |
| 60 / 60 / 3 (previous settings)                  | 336400 | 98/230, 118/236                  | 170/239, 96/172                     | 200, 211                     |
| 60 / 15 / 3                                      | 404533 | 238/239, 111/197                 | 240/240, 102/191                    | 46, 108                      |
| 60 / 15 / 0                                      | 430244 | 116/189, 99/195                  | 237/240, 178/193                    | 62, 138                      |
| 30 / 8 / 0                                       | 411944 | 222/239, 107/151                 | 240/240, 118/144                    | 33, 39                       |

Repeat diagnostics across both panels. Task duration includes startup, the interruption and sampling overhead. The two browser processes run concurrently and their task times are summed.

| Profile     | Native missed / sampled | Scheduled missed / sampled | Native first recovery, ms | Native / scheduled task seconds |
| ----------- | ----------------------- | -------------------------- | ------------------------: | ------------------------------- |
| 60 / 60 / 3 | 284/477                 | 159/415                    |                       491 | 2.93 / 11.44                    |
| 60 / 15 / 3 | 309/439                 | 85/436                     |                         8 | 6.05 / 10.28                    |
| 60 / 15 / 0 | 216/442                 | 43/441                     |                       254 | 10.88 / 12.96                   |
| 30 / 8 / 0  | 215/365                 | 22/382                     |                       116 | 6.12 / 10.36                    |

The previous native profile failed the existing half-equal gate once. Scheduling reduced deadline misses in the repeat, but consumed more main-thread time. Short GOPs reduced scheduled recovery time on these clips at a 20–28% size premium. The 60 fps short GOP without B-frames was selected for new encodes ahead of the wall trial. Validate genuine 60 fps motion, representative resolutions, streaming and scanout on independent devices before considering wider migration. These samples alone cannot justify a library re-encode.
