# Playback Surface Matrix

> Library limits cite submodule files rather than line numbers because
> `backend/src/routes/library/` is decomposed and lines shift frequently.

```text
┌──────────────────────┬───────┬──────────┬──────────┬──────────┬─────────────┬──────────────┬───────────┬────────┬──────┐
│        Button        │ Album │ Playlist │ My Liked │ Discover │ YT Playlist │ TIDAL Pl/Mix │ Local Mix │ Artist │ Vibe │
├──────────────────────┼───────┼──────────┼──────────┼──────────┼─────────────┼──────────────┼───────────┼────────┼──────┤
│ Play / Pause         │ x¹    │ x        │ x        │ x        │ x           │ x            │ x         │ x      │ x    │
├──────────────────────┼───────┼──────────┼──────────┼──────────┼─────────────┼──────────────┼───────────┼────────┼──────┤
│ Shuffle              │ x¹    │ x        │ x        │ x        │ x           │ x            │ x         │ x      │ x²   │
├──────────────────────┼───────┼──────────┼──────────┼──────────┼─────────────┼──────────────┼───────────┼────────┼──────┤
│ Add to Queue         │ x     │ x        │ x        │ x        │ x           │ x            │           │ x      │      │
├──────────────────────┼───────┼──────────┼──────────┼──────────┼─────────────┼──────────────┼───────────┼────────┼──────┤
│ Add to Playlist      │ x¹    │          │ x        │ x        │ x           │ x            │           │ x³     │      │
├──────────────────────┼───────┼──────────┼──────────┼──────────┼─────────────┼──────────────┼───────────┼────────┼──────┤
│ Like All             │ x¹    │ x        │          │          │ x           │ x            │           │ x³     │      │
├──────────────────────┼───────┼──────────┼──────────┼──────────┼─────────────┼──────────────┼───────────┼────────┼──────┤
│ Radio                │       │ x        │ x        │          │             │              │           │ x³     │      │
├──────────────────────┼───────┼──────────┼──────────┼──────────┼─────────────┼──────────────┼───────────┼────────┼──────┤
│ Download             │ x⁴    │          │          │          │             │              │           │ x⁵     │      │
├──────────────────────┼───────┼──────────┼──────────┼──────────┼─────────────┼──────────────┼───────────┼────────┼──────┤
│ Save as Playlist     │       │          │          │          │             │              │ x         │        │      │
├──────────────────────┼───────┼──────────┼──────────┼──────────┼─────────────┼──────────────┼───────────┼────────┼──────┤
│ Regenerate / Refresh │       │          │          │ x        │             │              │           │        │ x    │
├──────────────────────┼───────┼──────────┼──────────┼──────────┼─────────────┼──────────────┼───────────┼────────┼──────┤
│ Settings             │       │          │          │ x        │             │              │           │        │      │
├──────────────────────┼───────┼──────────┼──────────┼──────────┼─────────────┼──────────────┼───────────┼────────┼──────┤
│ Hide / Show          │       │ x        │          │          │             │              │           │        │      │
├──────────────────────┼───────┼──────────┼──────────┼──────────┼─────────────┼──────────────┼───────────┼────────┼──────┤
│ Delete               │       │ x⁶       │          │          │             │              │           │        │      │
├──────────────────────┼───────┼──────────┼──────────┼──────────┼─────────────┼──────────────┼───────────┼────────┼──────┤
│ Back                 │       │          │          │          │ x           │ x            │           │        │      │
└──────────────────────┴───────┴──────────┴──────────┴──────────┴─────────────┴──────────────┴───────────┴────────┴──────┘
```

Footnotes:

1. Owned (library) albums only
2. "Random" button — picks a random vibe seed
3. Library-source artists only
4. Unowned albums only (with downloads enabled)
5. Discovery artists or artists with available (unowned) albums
6. Playlist owner only

Hard Caps (enforced, user-facing)

```text
┌───────────────────────────────────┬─────────────────────────────────────────┬──────────────────────────────────────────────┐
│               What                │                  Limit                  │                    Where                     │
├───────────────────────────────────┼─────────────────────────────────────────┼──────────────────────────────────────────────┤
│ Listen Together queue on creation │ 500 tracks (MAX_QUEUE_SIZE)             │ backend/src/services/listenTogetherManager.ts│
├───────────────────────────────────┼─────────────────────────────────────────┼──────────────────────────────────────────────┤
│ Listen Together queue after       │ 500 tracks total; adds are truncated to │ backend/src/services/listenTogetherManager.ts│
│ creation                          │ the remaining capacity                  │                                              │
├───────────────────────────────────┼─────────────────────────────────────────┼──────────────────────────────────────────────┤
│ Persisted playback queue          │ 100 tracks (silently truncated on both  │ frontend/lib/audio/savedQueueWindow.ts,      │
│                                   │ ends)                                   │ backend/src/routes/playbackState.ts          │
├───────────────────────────────────┼─────────────────────────────────────────┼──────────────────────────────────────────────┤
│ Continue from another device      │ Last played within 24 hours; newest 10  │ backend/src/services/                        │
│                                   │ device snapshots are checked            │ playbackContinuationPolicy.ts,               │
│                                   │                                         │ playbackContinuation.ts                      │
├───────────────────────────────────┼─────────────────────────────────────────┼──────────────────────────────────────────────┤
│ Playlist tracks                   │ No cap                                  │ —                                            │
├───────────────────────────────────┼─────────────────────────────────────────┼──────────────────────────────────────────────┤
│ Liked tracks                      │ No cap                                  │ —                                            │
├───────────────────────────────────┼─────────────────────────────────────────┼──────────────────────────────────────────────┤
│ JSON body size (all APIs)         │ 1 MB                                    │ backend/src/index.ts                         │
└───────────────────────────────────┴─────────────────────────────────────────┴──────────────────────────────────────────────┘
```

Name Length Limits

```text
┌────────────────────────────┬───────────┬──────────────────────────────────────┐
│            What            │   Limit   │                Where                 │
├────────────────────────────┼───────────┼──────────────────────────────────────┤
│ Playlist name              │ 200 chars │ backend/src/routes/playlists.ts      │
├────────────────────────────┼───────────┼──────────────────────────────────────┤
│ Listen Together group name │ 80 chars  │ backend/src/routes/listenTogether.ts │
├────────────────────────────┼───────────┼──────────────────────────────────────┤
│ Username (first-run setup) │ 50 chars  │ backend/src/routes/onboarding.ts     │
└────────────────────────────┴───────────┴──────────────────────────────────────┘
```

Pagination Defaults / Maximums

```text
┌───────────────────────┬─────────┬───────────┬───────────────────────────────────────┐
│       Endpoint        │ Default │    Max    │                 Where                 │
├───────────────────────┼─────────┼───────────┼───────────────────────────────────────┤
│ Liked tracks          │ 100     │ 10,000    │ backend/src/routes/library/tracks.ts  │
├───────────────────────┼─────────┼───────────┼───────────────────────────────────────┤
│ Library tracks        │ 100     │ 10,000    │ backend/src/routes/library/tracks.ts  │
├───────────────────────┼─────────┼───────────┼───────────────────────────────────────┤
│ Library albums        │ 500     │ 10,000    │ backend/src/routes/library/albums.ts  │
├───────────────────────┼─────────┼───────────┼───────────────────────────────────────┤
│ Library artists       │ 50      │ 10,000    │ backend/src/routes/library/artists.ts │
├───────────────────────┼─────────┼───────────┼───────────────────────────────────────┤
│ Recently added albums │ —       │ 20 (hard) │ backend/src/routes/library/            │
│                       │         │           │ maintenance.ts                        │
├───────────────────────┼─────────┼───────────┼───────────────────────────────────────┤
│ Music search          │ 20      │ 100       │ backend/src/routes/search.ts          │
├───────────────────────┼─────────┼───────────┼───────────────────────────────────────┤
│ Podcast search        │ 20      │ 100       │ backend/src/routes/search.ts          │
├───────────────────────┼─────────┼───────────┼───────────────────────────────────────┤
│ Search offset         │ 0       │ 10,000    │ backend/src/routes/search.ts          │
│ (type-scoped)         │         │           │                                       │
├───────────────────────┼─────────┼───────────┼───────────────────────────────────────┤
│ Similar artists       │ 6       │ 50        │ backend/src/routes/search.ts          │
├───────────────────────┼─────────┼───────────┼───────────────────────────────────────┤
│ Vibe search           │ 20      │ 100       │ backend/src/routes/vibe.ts            │
└───────────────────────┴─────────┴───────────┴───────────────────────────────────────┘
```

Radio / Generated Content

```text
┌───────────────────────────┬─────────────────────────┬───────────────────────────────────────────────┐
│           What            │          Limit          │                     Where                     │
├───────────────────────────┼─────────────────────────┼───────────────────────────────────────────────┤
│ Radio tracks (standard)   │ 100 max, 50 default     │ backend/src/routes/library/radio.ts           │
├───────────────────────────┼─────────────────────────┼───────────────────────────────────────────────┤
│ Radio tracks (liked type) │ 10,000 max              │ backend/src/routes/library/radio.ts           │
├───────────────────────────┼─────────────────────────┼───────────────────────────────────────────────┤
│ Radio scalar candidates   │ 4,000                   │ backend/src/services/libraryRadioCache.ts:21  │
├───────────────────────────┼─────────────────────────┼───────────────────────────────────────────────┤
│ Radio ANN candidates      │ 500                     │ backend/src/services/libraryRadioCache.ts:24  │
├───────────────────────────┼─────────────────────────┼───────────────────────────────────────────────┤
│ Programmatic playlists    │ 20 tracks               │ backend/src/services/programmaticPlaylists/   │
├───────────────────────────┼─────────────────────────┼───────────────────────────────────────────────┤
│ Daily mixes               │ 10 tracks               │ backend/src/services/programmaticPlaylists/   │
├───────────────────────────┼─────────────────────────┼───────────────────────────────────────────────┤
│ Weekly mixes              │ 20 tracks               │ backend/src/services/programmaticPlaylists/   │
├───────────────────────────┼─────────────────────────┼───────────────────────────────────────────────┤
│ Mood mix                  │ 15 default, pool of 100 │ backend/src/services/moodBucketService.ts     │
└───────────────────────────┴─────────────────────────┴───────────────────────────────────────────────┘
```

UI Display Caps / Windows

```text
┌─────────────────────────────────┬───────┬──────────────────────────────────────────────┐
│              What               │ Limit │                    Where                     │
├─────────────────────────────────┼───────┼──────────────────────────────────────────────┤
│ Overlay related tracks          │ 8     │ frontend/components/player/overlay-tabs/     │
│                                 │       │ OverlayRelatedTab.tsx:271-277                │
├─────────────────────────────────┼───────┼──────────────────────────────────────────────┤
│ Overlay related artists         │ 9     │ frontend/components/player/overlay-tabs/     │
│                                 │       │ OverlayRelatedSections.tsx:202-208           │
├─────────────────────────────────┼───────┼──────────────────────────────────────────────┤
│ Overlay more-from-artist albums │ 6     │ frontend/components/player/overlay-tabs/     │
│                                 │       │ OverlayRelatedSections.tsx:253-259           │
├─────────────────────────────────┼───────┼──────────────────────────────────────────────┤
│ Long TrackList DOM window       │ >200; │ frontend/components/track/TrackList.tsx:     │
│                                 │ 20    │ 25-37,88-90                                  │
│                                 │ first │                                              │
├─────────────────────────────────┼───────┼──────────────────────────────────────────────┤
│ Full queue DOM window           │ 20    │ frontend/app/queue/page.tsx:479-493          │
│                                 │ first │                                              │
├─────────────────────────────────┼───────┼──────────────────────────────────────────────┤
│ Overlay queue DOM window        │ 20    │ frontend/components/player/overlay-tabs/     │
│                                 │ first │ OverlayQueueTab.tsx:111-126                  │
├─────────────────────────────────┼───────┼──────────────────────────────────────────────┤
│ Artist top tracks               │ 10    │ backend/src/routes/library/artists.ts        │
├─────────────────────────────────┼───────┼──────────────────────────────────────────────┤
│ Vibe search history             │ 5     │ frontend/app/vibe/page.tsx                   │
└─────────────────────────────────┴───────┴──────────────────────────────────────────────┘
```

Other

```text
┌───────────────────────┬───────────────────────────────┬────────────────────────────────────────┐
│         What          │             Limit             │                 Where                  │
├───────────────────────┼───────────────────────────────┼────────────────────────────────────────┤
│ Track mapping batch   │ 100 per request               │ backend/src/routes/trackMappings.ts    │
├───────────────────────┼───────────────────────────────┼────────────────────────────────────────┤
│ Like All concurrency  │ 8 parallel requests           │ frontend/hooks/useCollectionLikeAll.ts │
├───────────────────────┼───────────────────────────────┼────────────────────────────────────────┤
│ Subsonic random songs │ 500 max, 5,000 candidate pool │ routes/subsonic/albumSongLists.ts       │
└───────────────────────┴───────────────────────────────┴────────────────────────────────────────┘
```

The server saves a window of up to 100 entries of the playback queue. It starts up
to 10 entries before the current song. The browser keeps the full queue, so a reload
on the same device normally restores it. A queue that comes from the server has only
the window. Playlists and liked tracks have no cap.
