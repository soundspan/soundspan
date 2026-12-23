# Native Audio Element Engine

The native engine is the **default** direct-playback backend: it drives a single browser-owned `<audio>` element instead of Howler.js, implements the same `AudioEngine` contract as the other backends, and plugs into the hybrid runtime router — no orchestrator changes. Howler remains the gated fallback: set `STREAMING_ENGINE_MODE=howler` to revert a deployment, and the Android WebView platform pin selects Howler automatically.

## Why It Exists

Howler's abstractions carry a workaround tax for this app's direct-stream playback:

- Its `onend` is timer-polled and dies under background timer throttling (we bind a parallel native `ended` listener as a fallback).
- Its internal HTML5 audio pool can exhaust.
- Its unlock/autoplay dance needs retry scheduling and loop caps.
- Every track switch creates/destroys `Howl` instances; the gap between "old Howl not yet cleaned up" and "new Howl playing" is where double-play lives.

Owning one element makes double-play structurally impossible within the engine: assigning `audio.src` synchronously stops the old stream before the new one exists. The browser natively handles buffering, seeking, format detection, and autoplay policy.

**Hi-res audio is a design constraint.** The bare media-element pipeline is the best hi-res path a browser can offer for 24-bit/192 kHz FLAC. The engine never routes through an `AudioContext` except the one narrowly gated iOS bridge below.

## Selecting an Engine

The native engine is the default — no configuration needed. To revert a deployment to the legacy Howler engine:

```bash
# docker compose (frontend runtime env, not a build arg)
STREAMING_ENGINE_MODE=howler docker compose up -d frontend

# AIO
STREAMING_ENGINE_MODE=howler docker compose -f docker-compose.aio.yml up -d soundspan
```

Helm: set `STREAMING_ENGINE_MODE: howler` under the frontend deployment's runtime env (see `charts/soundspan/values.yaml`).

The flag doubles as a live diagnostic: a user reporting double-play or background playback death can be flipped between engines to isolate the layer.

## Selection Precedence

Selection is explicit and unit-tested (`frontend/lib/audio-engine/engineSelectionPolicy.ts`), highest priority first:

1. **Platform pins.** Android WebView is pinned to Howler even when the flag is `native` — Howler's Web Audio mode is the established fix for crackling/popping on track changes there.
2. **The engine-mode flag.** `native` (the default when unset) selects the native element engine; `howler` selects the legacy engine.
3. **Default.** Native (`DEFAULT_STREAMING_ENGINE_MODE` in `frontend/lib/audio-engine/types.ts`).

## Architecture

| Piece                | File                                                    | Role                                                                                                                                                                                                                                                                                                 |
| -------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Policy state machine | `frontend/lib/audio-engine/nativeAudioElementPolicy.ts` | Pure transition function owning every playback decision: lifecycle states, single load path with autoplay captured at load time, queued seeks before readiness, seek-mark suppression of stale `timeupdate` positions, bounded retry exhaustion, autoplay gesture retry, media-error classification. |
| Controller           | `frontend/lib/audio-engine/nativeAudioElementEngine.ts` | Applies transitions and executes effects against the single engine-owned element. No decision logic of its own.                                                                                                                                                                                      |
| iOS bridge           | `frontend/lib/audio-engine/iosStandalonePwaBridge.ts`   | The one sanctioned `AudioContext` path (below).                                                                                                                                                                                                                                                      |
| Selection policy     | `frontend/lib/audio-engine/engineSelectionPolicy.ts`    | Direct-slot selection precedence and Android WebView detection.                                                                                                                                                                                                                                      |

Key behaviors:

- **Native is a direct mode.** Direct stream URLs are used exactly as in howler mode. (The Video.js segmented/DASH engine was removed; direct playback is the only path.)
- **End detection** is the native `ended` event only — it is media-pipeline driven and fires under background timer throttling. No heartbeat/polling monitors; position updates come from `timeupdate` plus a 1 s ticker.
- **Saved files** play from object URLs. `DeviceFileUrls` in `frontend/lib/deviceLibrary/fileUrls.ts` owns them. Load and preload of a track get the same URL. A URL stays valid while the engine has it loaded or preloaded, so an engine recovery can reload it. The orchestrator handles a broken copy itself: it marks the copy as missing and selects the stream, or skips the track without a server.
- **Seeks** are direct `currentTime` assignments. A seek requested while loading is stored and applied on `loadedmetadata` (load-bearing for podcast/audiobook resume-at-position). A ~300 ms seek mark suppresses stale positions instead of lock flags and timers.
- **Playback controls** use the current state of the audio element. A queued pause or playing event cannot replace a later action. A previous play request cannot re-enable retries after Pause or Stop. If a network error interrupts a pending resume, the retry keeps the position and the latest playback choice.
- **Autoplay policy** uses the native `play()` promise. `NotAllowedError` surfaces a user-gesture requirement and arms one gesture retry. Gesture, focus, visibility and timer retries share the same pending state. Automatic retries retain their limits.
- **Auth rotation**: stream URLs carry rotating tokens. A media error after a long pause (≥ 60 s) is classified as a stale source and recovered by reloading from the orchestrator-provided source at the current position, distinct from genuine network failure.
- **Background/network errors** (`MEDIA_ERR_NETWORK` while the page is hidden — the canonical iOS session-reclaim signature) preserve the current media so the existing foreground-recovery path can retry on return, and error payloads carry the `MEDIA_ERR_*` name plus the numeric code as a string for the orchestrator's classification.
- **Preload** uses a single muted, never-playing buffer element (capped at one) to warm the browser cache for the next track; the main element still performs the only audible load. The existing `nextTrackPreloadPolicy` behavior is preserved.
- **BFCache**: `pageshow` with `persisted=true` revalidates engine state against the element so a restored page cannot desync from React state.
- **No silent-audio keepalive loops and no Web Locks** — a persistent silent element steals audio focus from Bluetooth/CarPlay, and `navigator.locks` is insufficient on iOS.

## Controls during startup

Each selection starts with its own playback choice. A queue advance can
start the next recording while the previous track still shows as paused.
Pause during a load cancels autoplay on the engine and on the load listener.
Play during that load waits for the saved position before starting playback.
Listen Together followers wait for the group playback command.

While the native player waits for metadata, a scheduled network retry
continues with the latest playback choice. Stop cancels the retry. A browser
autoplay block keeps its gesture handler until playback starts, the listener
pauses or the player retires the source.

## Howler playback

The fallback player uses the same event handlers for a fresh load and a
buffered track. Stop unloads the active sound and cancels its retries. A
separately buffered next track stays available. Play after Stop starts a
fresh attempt. Pause keeps the current sound and cancels pending autoplay.

Howler gets the format of a saved file from its MIME type, because an object
URL has no extension. It plays saved files through HTML audio on every
platform. Web Audio would request the URL, and the content security policy
forbids that.

Each callback checks which sound owns the current attempt, even when the
listener selects the same URL again. Android WebView retries a failed load
up to three times with delays of 500, 1000 and 1500 ms. Playback errors
report media codes and recovery categories without forwarding raw transport
messages to listeners.

## The iOS Standalone PWA AudioContext Bridge

In standalone (installed) PWAs, iOS suspends background audio behavior of a bare `HTMLAudioElement` — the next track fails to auto-play at track end and MediaSession controls go dead while the UI still claims "playing" ([WebKit bug 261858](https://bugs.webkit.org/show_bug.cgi?id=261858); Safari-tab playback is unaffected). Routing the element through an `AudioContext` (`createMediaElementSource` → `destination`) holds the audio session durably.

The bridge is gated to **iOS user agent AND `display-mode: standalone`** only, set up lazily on the first user-gesture play. Desktop, Android, and iOS Safari tabs keep the bare-element hi-res path. iOS hardware output is 48 kHz regardless, so the bridge costs nothing there.

## Telemetry & Soak

All playback client metrics (`[Playback][ClientMetric]` log lines and the backend beacon) carry two engine tags:

- `engineMode` — the deployment flag (`STREAMING_ENGINE_MODE` as resolved). Identifies the rollout cohort.
- `activeEngine` — the engine actually driving playback at the moment of the event (`howler` or `native`). Platform pins (Android WebView → howler) make this legitimately diverge from `engineMode`, so use `activeEngine` for performance/error comparison and `engineMode` for cohort segmentation. A divergence outside those known cases (e.g. `engineMode: native` with `activeEngine: howler` on a non-WebView client) indicates a selection-policy bug.

In historical logs, `player.howler_startup` is the old name for
`player.engine_startup`, and client-signal ingestion previously used
`route.client.signal` / `[SegmentedStreaming.Trace]` to
`playback.client.signal` / `[Playback.Trace]`. The always-on client-signal
metric log identity likewise moved from `[SegmentedStreaming][Metric]` to
`[Playback.Metric]`, and client-ingestion errors moved from the
`[SegmentedStreaming]` scope to `[Playback]`. (The segmented manifest,
segment, and session traces themselves were removed with the segmented
engine.)

Compare playback errors by `MEDIA_ERR` code, start latency and recovery attempts over the same observation period for both engines. The `NativeAudioEngine` logger tags `playback_start_latency`, `recovery_attempt`, `playback_error` and `load_retry_applied` with `engineMode: native`.

The `load_retry_applied` event reports the attempt number. Stream addresses, browser error text and listener exceptions stay out of these events. Playback errors keep the media code and the network or temporary availability category used for recovery.

The criteria for evaluating any deployment that reverts to `howler` and considers switching back: no metric regression against the howler baseline and zero new double-play/background-death reports over a soak window.

## Manual Test Matrix (re-run when the engine changes materially)

- Desktop Chrome/Firefox/Safari playback, seek, track advance
- 24/192 FLAC plays via the bare element pipeline (no AudioContext in the default path)
- iOS Safari tab; iOS installed PWA (backgrounded ≥ 5 min, lock screen controls, AirPods/CarPlay)
- Android Chrome (screen off ≥ 5 min, Bluetooth); Android WebView stays pinned to Howler
- Phone-call interruption resume on iOS and Android
- Listen Together session with the native engine on at least one participant
- Podcast/audiobook resume-at-position (queued-seek path)
- MediaSession state after engine error, queue clear, and background track advance

## Rollout

The engine matrix is native (default) plus Howler (the permanent gated fallback). The Tauri adapter and the Video.js segmented engine were removed; crossfade and true bit-perfect hi-res output remain out of scope (impossible from web APIs).

## References

- [Native engine proposal](https://github.com/soundspan/soundspan/issues/42)
- [Removal of the segmented engine](https://github.com/soundspan/soundspan/issues/534)
