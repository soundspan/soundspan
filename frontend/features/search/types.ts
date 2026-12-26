import type { Track } from "@/lib/audio-state-context";
import type { StreamingCopy } from "@/lib/searchMatchStore";
import type { Track as LibraryBrowseTrack } from "@/features/library/types";
import type { SongFacts } from "./songIdentity";
import type { RemoteBadgeSource } from "@/components/ui/RemoteSourceBadges";
import type {
    FederatedTrackPeer,
    UnifiedTrackSource,
} from "@soundspan/media-metadata-contract";

export type FilterTab =
    "all" | "library" | "discover" | "podcasts" | "peers" | "soulseek";

export interface Artist {
    id: string;
    name: string;
    heroUrl?: string;
    mbid?: string;
    image?: string;
    source?: UnifiedTrackSource;
    peer?: FederatedTrackPeer;
}

export interface Album {
    id: string;
    title: string;
    coverUrl?: string;
    /** Release kind, for example "Album" or "Single". */
    primaryType?: string;
    albumId?: string;
    artist?: {
        name: string;
    };
    /** `remote` marks one of the viewer's streaming-only albums. */
    source?: UnifiedTrackSource | "remote";
    peer?: FederatedTrackPeer;
    /** Streaming services the viewer liked this album's songs on. */
    remoteSources?: RemoteBadgeSource[];
}

export interface Podcast {
    id: string;
    title: string;
    author?: string;
    imageUrl?: string;
    episodeCount?: number;
}

export interface Episode {
    id: string;
    title: string;
    description?: string | null;
    podcastId: string;
    podcastTitle: string;
    publishedAt: Date | string;
    duration: number;
    audioUrl: string;
}

export interface Audiobook {
    id: string;
    title: string;
    author?: string | null;
    narrator?: string | null;
    series?: string | null;
    description?: string | null;
    coverUrl?: string | null;
    duration?: number | null;
}

export interface LibraryTrack {
    loudnessLufs?: number | null;
    truePeakDb?: number | null;
    id: string;
    title: string;
    duration: number;
    album: {
        albumLoudnessLufs?: number | null;
        albumTruePeakDb?: number | null;
        id: string;
        title: string;
        coverUrl?: string | null;
        artist: {
            id: string;
            mbid?: string;
            name: string;
        };
    };
    // Metadata override fields
    displayTitle?: string | null;
    displayTrackNo?: number | null;
    hasUserOverrides?: boolean;
    source?: UnifiedTrackSource;
    peer?: FederatedTrackPeer;
}

export interface SearchResult {
    artists?: Artist[];
    albums?: Album[];
    podcasts?: Podcast[];
    tracks?: LibraryTrack[];
    audiobooks?: Audiobook[];
    episodes?: Episode[];
    /** The viewer's liked TIDAL / YouTube Music songs that are not in the library. */
    remoteTracks?: LibraryBrowseTrack[];
    /** The viewer's streaming-only albums (albums of their liked streaming songs). */
    remoteAlbums?: Album[];
}

export interface DiscoverResult {
    type: "music" | "podcast" | "track";
    id?: string;
    name: string;
    mbid?: string;
    image?: string;
    artist?: string;
    album?: string | null;
    coverUrl?: string;
    description?: string;
    feedUrl?: string;
    genres?: string[];
    trackCount?: number;
    listeners?: number;
    durationSec?: number | null;
    /** Facts from when the row was first ranked. They decide whether it shows. */
    firstFacts?: SongFacts;
    /** The step of the merge that first ranked the row. */
    step?: number;
    /** The later step that added the length, when the row came without one. */
    lengthStep?: number;
    isrc?: string | null;
    /** Set when TIDAL has this song. It then plays without matching. */
    tidalTrackId?: number;
    /** Set when YouTube Music has this song. It then plays without matching. */
    youtubeVideoId?: string;
    /** What each service calls its copy. A row can show another catalog's facts. */
    copies?: { tidal?: StreamingCopy; youtube?: StreamingCopy };
    /** Set when the library or a linked server has this song. It plays first. */
    libraryTrack?: Track;
}

export interface AliasInfo {
    original: string;
    canonical: string;
    mbid?: string;
}

export interface DiscoverResponse {
    results: DiscoverResult[];
    aliasInfo: AliasInfo | null;
}

export interface SimilarArtistsResponse {
    similarArtists: DiscoverResult[];
}

export interface SoulseekResult {
    username: string;
    path: string;
    filename: string;
    size: number;
    bitrate: number;
    format: string;
    parsedArtist?: string;
    parsedAlbum?: string;
    parsedTitle?: string;
}
