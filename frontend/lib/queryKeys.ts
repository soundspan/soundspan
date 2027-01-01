/**
 * The single source of truth for React Query cache keys.
 *
 * Every queryKey in the app must come from this factory (a lint rule bans
 * literal `queryKey: [...]` arrays elsewhere), so key shapes can change
 * without silently orphaning hand-written twins in invalidation sites
 * (GH #786). `...All()` entries are prefix keys for invalidating every
 * parameterized variant of a domain.
 */

export type AlbumDetailsSource = "library" | "remote" | "discovery";
/** Provider pages that require a listener-specific cache key. */
export type BrowsePage =
    | readonly [
          "browse",
          "tidal",
          "home" | "explore" | "genres" | "moods" | "mixes",
      ]
    | readonly ["browse", "ytmusic", "mixes"];
export const queryKeys = {
    playbackContinuation: () => ["playback-continuation"] as const,

    // Artist queries
    artist: (id: string) => ["artist", id] as const,
    artistDetails: (id: string, source?: "library" | "discovery" | null) =>
        ["artist", "details", id, source || "unknown"] as const,
    artistLibrary: (id: string) => ["artist", "library", id] as const,
    artistDiscovery: (id: string) => ["artist", "discovery", id] as const,

    // Album queries
    album: (id: string) => ["album", id] as const,
    albumDetails: (id: string, source?: AlbumDetailsSource | null) =>
        ["album", "details", id, source || "unknown"] as const,
    albumLibrary: (id: string) => ["album", "library", id] as const,
    albumDiscovery: (id: string) => ["album", "discovery", id] as const,
    albums: (filters?: Record<string, unknown>) => ["albums", filters] as const,
    // Library queries
    library: () => ["library"] as const,
    libraryArtists: (params: {
        filter?: string;
        sortBy?: string;
        limit?: number;
        offset?: number;
        origin?: string;
    }) => ["library", "artists", params] as const,
    libraryAlbums: (params: {
        filter?: string;
        sortBy?: string;
        limit?: number;
        offset?: number;
        origin?: string;
    }) => ["library", "albums", params] as const,
    libraryTracks: (params: {
        sortBy?: string;
        limit?: number;
        offset?: number;
        origin?: string;
    }) => ["library", "tracks", params] as const,
    likedPlaylist: (limit: number = 10_000) =>
        ["library", "liked-playlist", limit] as const,
    recentlyListened: (limit?: number) =>
        ["library", "recently-listened", limit] as const,
    recentlyAdded: (limit?: number) =>
        ["library", "recently-added", limit] as const,

    // Recommendations
    recommendationsAll: () => ["recommendations"] as const,
    forYou: () => ["recommendations", "for-you"] as const,
    recommendations: (limit?: number) =>
        ["recommendations", "for-you", limit] as const,
    suggestionImage: (id: string) => ["recommendations", "image", id] as const,
    trendingSongs: () => ["recommendations", "trending"] as const,
    releaseLists: () => ["releases", "lists"] as const,
    newReleases: () => ["releases", "lists", "for-you"] as const,
    releaseRadar: () => ["releases", "lists", "radar"] as const,
    releaseCover: (albumMbid: string) =>
        ["releases", "cover", albumMbid] as const,
    similarArtists: (seedArtistId: string, limit?: number) =>
        ["recommendations", "artists", seedArtistId, limit] as const,
    similarAlbums: (seedAlbumId: string, limit?: number) =>
        ["recommendations", "albums", seedAlbumId, limit] as const,

    // Search
    search: (query: string, type?: string, limit?: number, source?: string) =>
        ["search", query, type, limit, source] as const,
    discoverSearch: (query: string, type?: string, limit?: number) =>
        ["search", "discover", query, type, limit] as const,
    catalogAll: () => ["search", "catalog"] as const,
    catalogSongs: (provider: string, query: string) =>
        ["search", "catalog", "songs", provider, query] as const,
    catalogAlbums: (provider: string, query: string) =>
        ["search", "catalog", "albums", provider, query] as const,
    catalogArtists: (provider: string, query: string) =>
        ["search", "catalog", "artists", provider, query] as const,
    discoverSimilar: (artist: string, mbid: string, limit: number) =>
        ["search", "discover", "similar", artist, mbid, limit] as const,

    // Playlists
    playlists: () => ["playlists"] as const,
    playlist: (id: string) => ["playlist", id] as const,

    // Discover Weekly
    discoverWeekly: () => ["discover", "weekly"] as const,

    // Mixes
    mixes: () => ["mixes"] as const,
    mix: (id: string) => ["mix", id] as const,
    mixAll: () => ["mix"] as const,

    // Popular artists
    popularArtists: (limit?: number) => ["popular-artists", limit] as const,

    // Audiobooks
    audiobooks: (params?: { limit?: number; offset?: number }) =>
        ["audiobooks", params?.limit ?? null, params?.offset ?? null] as const,
    audiobook: (id: string) => ["audiobook", id] as const,

    // Podcasts
    podcasts: () => ["podcasts"] as const,
    podcast: (id: string) => ["podcast", id] as const,
    topPodcasts: (limit?: number, genreId?: number) =>
        ["podcasts", "top", limit, genreId] as const,

    // Home browse feed
    homeFeaturedPlaylists: (limit?: number) =>
        ["home", "featured-playlists", limit] as const,

    // Browse (YT Music) — used by Explore page
    browseHomeShelves: () => ["browse", "ytmusic", "home"] as const,
    browseCharts: () => ["browse", "ytmusic", "charts"] as const,
    browseCategories: () => ["browse", "ytmusic", "categories"] as const,
    browseYtMusicMixes: () => ["browse", "ytmusic", "mixes"] as const,

    // Browse (TIDAL) — used by Explore page
    browseTidalAll: () => ["browse", "tidal"] as const,
    browseTidalHome: () => ["browse", "tidal", "home"] as const,
    browseTidalExplore: () => ["browse", "tidal", "explore"] as const,
    browseTidalGenres: () => ["browse", "tidal", "genres"] as const,
    browseTidalMoods: () => ["browse", "tidal", "moods"] as const,
    browseTidalMixes: () => ["browse", "tidal", "mixes"] as const,
    personalBrowse: (
        page: BrowsePage,
        scope: { userId: string; shared?: boolean } | null,
    ) => [...page, scope] as const,

    // Prefix keys for whole-domain invalidation of the parameterized entries
    libraryArtistsAll: () => ["library", "artists"] as const,
    libraryAlbumsAll: () => ["library", "albums"] as const,
    libraryTracksAll: () => ["library", "tracks"] as const,
    likedPlaylistAll: () => ["library", "liked-playlist"] as const,

    // Library radio aggregates
    libraryGenres: () => ["library", "genres"] as const,
    libraryDecades: () => ["library", "decades"] as const,
    radioMosaicType: (filterType: string) =>
        ["radio", "mosaic", filterType] as const,
    radioMosaic: (
        filterType: string,
        filterValue: string,
        tileCount: number,
        dailySeed: string,
    ) =>
        [
            "radio",
            "mosaic",
            filterType,
            filterValue,
            tileCount,
            dailySeed,
        ] as const,

    // Notifications
    notifications: () => ["notifications"] as const,
    unreadNotificationCount: () => ["unread-notification-count"] as const,

    // Downloads
    downloadHistory: () => ["download-history"] as const,
    activeDownloads: () => ["active-downloads"] as const,
    activeYouTubeDownloads: (userId: string | undefined) =>
        ["yt-active-downloads", userId] as const,

    // Every account, for administrators
    adminUsers: () => ["admin-users"] as const,

    // Enrichment admin surfaces
    enrichmentFailuresAll: () => ["enrichment-failures"] as const,
    enrichmentFailures: (type: string, page: number) =>
        ["enrichment-failures", type, page] as const,
    enrichmentFailureCounts: () => ["enrichment-failure-counts"] as const,
    enrichmentProgress: () => ["enrichment-progress"] as const,
    enrichmentStatus: () => ["enrichment-status"] as const,
    enrichmentConcurrency: () => ["enrichment-concurrency"] as const,
    analysisWorkers: () => ["analysis-workers"] as const,

    // Peer playlists
    peerPlaylistsAll: () => ["peer-playlists"] as const,
    peerPlaylistsBrowse: () => ["peer-playlists", "browse"] as const,
    peerPlaylistDetail: (peerId: string, remoteId: string) =>
        ["peer-playlists", "detail", peerId, remoteId] as const,
    peerPlaylistsFollowed: () => ["peer-playlists", "followed"] as const,

    // Track preference
    trackPreference: (trackId: string) =>
        ["track-preference", trackId] as const,

    // Music requests
    musicRequests: () => ["music-requests"] as const,

    // Listening preferences. The draft lives only in this cache, which every
    // sign-in and sign-out clears.
    listeningPreferences: (userId: string) =>
        ["listening-preferences", "saved", userId] as const,
    listeningPreferencesDraft: (userId: string) =>
        ["listening-preferences", "draft", userId] as const,
    /** Mutation key shared by save, skip and reset. */
    listeningPreferencesWrite: (userId: string) =>
        ["listening-preferences", "write", userId] as const,
    listeningChoices: (kind: "artists" | "genres", q: string) =>
        ["listening-preferences", "choices", kind, q] as const,

    // Personal station tuning, its unsaved edits and its mutation key
    stationSettings: (userId: string) =>
        ["station-settings", "saved", userId] as const,
    stationSettingsDraft: (userId: string) =>
        ["station-settings", "draft", userId] as const,
    stationSettingsWrite: (userId: string) =>
        ["station-settings", "write", userId] as const,

    // Settings
    userSettings: (userId?: string) =>
        userId
            ? (["user-settings", userId] as const)
            : (["user-settings"] as const),
    scrobblingStatus: () => ["scrobbling-status"] as const,
    tidalStreamingStatus: (userId?: string) =>
        userId
            ? (["tidal-streaming-status", userId] as const)
            : (["tidal-streaming-status"] as const),
    providerMatches: (
        provider: "tidal" | "youtube",
        userId: string,
        request?: object,
    ) =>
        request
            ? (["provider-matches", provider, userId, request] as const)
            : (["provider-matches", provider, userId] as const),
    albumMappings: (userId: string, albumId?: string, tracks?: object) =>
        albumId
            ? (["album-mappings", userId, albumId, tracks] as const)
            : (["album-mappings", userId] as const),
    ytMusicStatus: (userId?: string) =>
        userId
            ? (["ytmusic-status", userId] as const)
            : (["ytmusic-status"] as const),

    // Podcast discovery
    podcastDiscoveryGenres: () => ["podcasts", "discovery", "genres"] as const,
    podcastGenre: (id: number) =>
        ["podcasts", "discovery", "genre", id] as const,
    podcastPeers: () => ["podcasts", "peers"] as const,

    // Play history of one listener. Clearing history resets the whole domain.
    playHistoryAll: () => ["play-history"] as const,
    recentPlays: (userId: string | undefined, limit: number) =>
        ["play-history", "recent", userId, limit] as const,
    listeningStatistics: (
        userId: string | undefined,
        query: object,
        timezone: string,
    ) => ["play-history", "statistics", userId, query, timezone] as const,

    // Vibe map
    vibeMap: () => ["vibe", "map"] as const,
    vibeMapAnchors: (trackId: string) =>
        ["vibe", "map", "anchors", trackId] as const,
    vibeCalibration: () => ["vibe", "calibration"] as const,

    // Source file, playback representation and connection-specific player readings.
    playbackQuality: (
        userId: string,
        source: "youtube" | "tidal" | "local" | "playback",
        target?: object | null,
    ) =>
        target === undefined
            ? (["playback-quality", userId, source] as const)
            : (["playback-quality", userId, source, target] as const),

    // Player overlay related-content
    playerRelatedTracks: (trackId: string | undefined) =>
        ["player-related-tracks", trackId] as const,
    playerRelatedArtists: (
        artistName: string | undefined,
        artistMbid: string | undefined,
    ) => ["player-related-artists", artistName, artistMbid] as const,
    playerRelatedAlbums: (artistId: string | undefined) =>
        ["player-related-albums", artistId] as const,
};
