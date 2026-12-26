# Personal station

Status: shipped (partial: completion and early-skip signals remain design phase).

A personal station is a queue that keeps going. It mixes songs the listener knows with songs they have not played, follows three tuning controls, and asks for more songs before the queue ends.

## Boundaries

- Tuning, history and dislikes are private to one listener. Station candidates never enter the shared radio cache.
- Selection reads stored rows only. It makes no provider search, discovery or acquisition call.
- `LIBRARY` uses local files only. A local file has no provider fallback at stream time. `ALL` adds tracks of active peers and the listener's own liked songs of connected providers.
- The server keeps no session. The player reports its recent queue with each request, so any backend process can answer.
- Saved radio playlists and Discover Weekly do not use this policy.

## Candidate pool

`backend/src/services/personalStation/stationPool.ts` builds at most 400 candidates.

| Lane | Most | Kind |
| --- | --- | --- |
| Liked songs, random sample | 70 | Familiar |
| Most played | 50 | Familiar |
| Last played, including the last 24 hours | 50 | Familiar |
| Saved artists and genres, scaled by the taste weight | 50 | Familiar |
| Liked provider songs, `ALL` only | 50 | Familiar |
| Never played, random sample | 90 | Fresh |
| Least played | 40 | Fresh |
| Random fallback | Rest of the pool | Fresh |

Except for the last-played and provider lanes, each lane reads tracks that can play now, are not disliked, were not served, and were not played in 24 hours. The fallback runs until four usable candidates exist per requested song, or for five pages of 100. When fewer usable candidates than requested songs remain, a second pass adds recent songs. Offline peers and disliked songs therefore cannot hide a shortage.

Copies of one recording collapse into one candidate. The evidence is `dedupOfTrackId`, an active `TrackMapping` (one that joins TIDAL and YouTube Music without a library track also counts), `recordingMbid` or `audioHash`, directly or through another copy. The server follows stored links until nothing new appears, also through copies outside the pool. Each resolution, which is the first pool or one fallback page, follows at most 12 rounds. One request looks up at most 20,000 identities in total. A recording that exceeds this budget is left out. Deduplication, dislikes and repeat checks use the same complete identities. Titles are never evidence, so live versions and remixes stay separate. The local copy wins, then a peer, then a provider. A copy that cannot play now, such as one on an offline peer, does not hide a provider copy.

A disliked recording leaves the pool before ranking. The check covers all its copies, removed and hidden ones too, and dislikes of TIDAL and YouTube Music rows (`DislikedRemoteTrack`). A like at least as recent as the dislike wins for the same track.

## Ranking

`stationRanker.ts` is pure. The caller passes the clock and the random source.

1. Sort by energy distance plus a random spread of up to 0.2. Energy is `calculateEnhancedArousal` for reliable enhanced analysis, and `arousal` or `energy` otherwise.
2. A track without analysis gets a fixed distance of 0.35. It ranks behind a good match and ahead of a clear mismatch. When any energy is fine, analysis has no effect.
3. Merge the familiar and fresh lanes so that each stretch holds the tuned share. When one lane runs out, the other fills its places.
4. Allow two songs per artist in the batch and the 20 songs before it. The player reports recent artists, so the cap holds across batches.
5. Separate songs of one artist, starting with the artist that played last.

## Relaxation order

Each level only fills places that the levels before it left open.

| Level | Rule |
| --- | --- |
| `strict` | Leave out served songs and everything played in 24 hours. Apply the artist cap. |
| `recent_plays` | Shorten the window to 4 hours. |
| `artist_cap` | Raise the artist cap one song at a time. |
| `repeats` | Allow repeats, except the most recent 20 songs or half the pool, whichever is smaller. Songs heard longest ago come first. |

`exhausted: true` means that no eligible song exists. When a source failed and nothing else can play, the server answers a retryable 503 instead. No level brings back a disliked recording.

## Player session

`frontend/lib/station/` holds the session. Each song that the station adds carries the station id.

- The player asks for ten songs when five or fewer are left in play order, shuffle included. One request runs at a time. A failed request retries after 1 and 4 seconds, then waits for the next song.
- A refill appends songs. It never changes the play state, the current song or the position.
- When the last song ends while a refill is loading, playback goes on as soon as the songs arrive. A pause, Play, a new selection or the end of the station cancels that.
- A start waits for tuning edits that are not saved yet. When the tuning changes while the first batch loads, the player discards the batch and asks again before it plays.
- The queue keeps the 50 newest played station songs. The session remembers older ones, up to 200, for the next requests.
- Switching to `LIBRARY` also removes the played remote songs of the station, so a new shuffle cannot bring them back. The current one leaves when playback moves on.
- Each batch names the source setting that the server applied. The session follows it, because another device can change it. The Radio controls show it too, and unsaved edits stay. A batch without a usable song counts as a failed refill, unless the server reports exhaustion.
- A tuning change replaces station songs that did not play. The current song and songs the listener queued stay. A song that the listener queues loses the station id.
- A refill keeps the play occurrence, so it never starts a second play of the current song.
- Replies are dropped after a tuning, queue or account change.
- Replacing or clearing the queue, a queue continued from another device, Match Vibe, a Listen Together group and signing out end the station. So does playback of a podcast or an audiobook, also one from the queue. A restored queue without station ids also ends it.
- Automatic Match Vibe waits while a station is on.
- An older server answers 404 during a rolling update. The player then says that the server does not support stations. An older player ignores the endpoint.

## Evaluation

`stationReplay.ts` in the service's test directory replays a week of 100 songs per day on fixed catalogs. Ranker and baseline get the same catalogs and the same start seed. The baseline is the diverse random station in `stationBaseline.ts`. Familiarity is 50 and any energy is allowed.

| Catalog | Policy | Repeats in 24 hours | Repeats in 7 days | Artists heard on day 1 | Places filled | Largest share of one artist in 30 songs |
| --- | --- | --- | --- | --- | --- | --- |
| Sparse: 200 songs, 40 artists | Ranker | 0% | 71.4% | 97.5% | 100% | 13.3% |
| | Baseline | 3.7% | 71.4% | 100% | 100% | 10.0% |
| Eclectic: 1,500 songs, 250 artists | Ranker | 0% | 18.3% | 30.8% | 100% | 10.0% |
| | Baseline | 0% | 13.3% | 36.0% | 100% | 6.7% |
| Tiny: 15 songs, 3 artists | Ranker | 97.9% | 97.9% | 100% | 100% | 40.0% |
| | Baseline | 97.9% | 97.9% | 100% | 100% | 50.0% |
| Unanalyzed: 800 songs, 100 artists | Ranker | 0% | 31.9% | 61.0% | 100% | 10.0% |
| | Baseline | 0% | 21.9% | 72.0% | 100% | 10.0% |

Seven days hold 700 plays, so 71.4% is the lowest possible weekly repeat share for 200 songs. The ranker repeats more over a week than the baseline because half of its songs come from the smaller familiar lane.

The replay measures ranking only. `personalStationPostgres.integration.test.ts` proves which tracks reach the pool. The scale lane prints the p95 of 20 consecutive refills on 100,000 tracks and fails above 2 seconds. This document records no measured p95.

## Rollout thresholds

`stationEvaluation.test.ts` enforces these limits. A new policy must meet them before it serves listeners.

| Measure | Limit |
| --- | --- |
| Places filled with a playable song | 100% |
| Repeats in 24 hours, except the tiny catalog | 0% |
| Repeats in 7 days | At most 12 percentage points above the baseline |
| Artists heard on day 1 | At least 75% of the baseline |
| Largest share of one artist in 30 songs, except the tiny catalog | 20% |
| Tiny catalog | No measure worse than the baseline |

When the ranker throws, the baseline serves the batch. `soundspan_station_refills_total{outcome="baseline"}` counts it.

## Deferred: completion and skip signals

Completions and early skips could improve ranking. They need reliable play measurement first. Only songs that the station served may count. A network failure or an interrupted session must not count as a dislike.
