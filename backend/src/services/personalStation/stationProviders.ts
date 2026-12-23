/**
 * Songs from the listener's own provider likes. Reads stored rows only: no
 * provider search, discovery or acquisition.
 */
import { config } from "../../config";
import { trackPlayableNowWhere } from "../../utils/librarySorting";
import { sampleUniform } from "../artistSlotAllocation";
import { loadRemoteLibrarySet, toLibraryRemoteTrack } from "../remoteLibrary";
import { hydrateRemoteLibraryTracks } from "../remoteLibrary/remoteDisplayHydration";
import type {
    HydratedRemoteLibraryTrack,
    RemoteLibraryTrack,
} from "../remoteLibrary/types";
import { hasAnyKey, providerIdentityKeys } from "./recordingIdentity";
import { stationArtistKey } from "./stationCandidates";
import type { StationCandidate } from "./stationTypes";

/** Provider candidates and the payload each one plays with. */
export interface ProviderLane {
    candidates: StationCandidate[];
    payloads: Map<string, object>;
}

const isStreamable = (row: HydratedRemoteLibraryTrack): boolean =>
    row.provider === "tidal"
        ? row.track.tidalId > 0
        : row.track.videoId.trim().length > 0;

const keysOf = (row: RemoteLibraryTrack): string[] =>
    providerIdentityKeys(row.provider, {
        id: row.providerRowId,
        mappings: row.mappings,
    });

function toProviderCandidate(
    row: HydratedRemoteLibraryTrack,
    payload: ReturnType<typeof toLibraryRemoteTrack>,
): StationCandidate {
    return {
        id: payload.id,
        keys: keysOf(row),
        artistKey: stationArtistKey(payload.artist.name),
        source: row.provider,
        // Every provider row in this set is an explicit like.
        lane: "familiar",
        energy: null,
    };
}

/**
 * Sample liked TIDAL and YouTube Music songs of connected providers. Songs
 * the listener heard or queued recently only fill places that stay open.
 */
export async function loadProviderLane(
    userId: string,
    recentKeys: ReadonlySet<string>,
    take: number,
    rng: () => number,
): Promise<ProviderLane> {
    const { tracks } = await loadRemoteLibrarySet(userId, {
        // A copy on an offline peer cannot replace a song that can play.
        counterpart: trackPlayableNowWhere(config.features.federation),
    });
    const isRecent = (row: RemoteLibraryTrack) =>
        hasAnyKey({ keys: keysOf(row) }, recentKeys);
    const open = sampleUniform(
        tracks.filter((row) => !isRecent(row)),
        take,
        rng,
    );
    const recent = sampleUniform(
        tracks.filter(isRecent),
        take - open.length,
        rng,
    );
    const hydrated = await hydrateRemoteLibraryTracks([...open, ...recent]);
    const lane: ProviderLane = { candidates: [], payloads: new Map() };
    for (const row of hydrated.filter(isStreamable)) {
        const payload = toLibraryRemoteTrack(row);
        lane.payloads.set(payload.id, payload);
        lane.candidates.push(toProviderCandidate(row, payload));
    }
    return lane;
}
