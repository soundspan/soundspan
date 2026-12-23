import type { Track } from "../audio-state-context";
import { type ApiClientConstructor } from "./core";
import { isRadioTrack } from "./library";
import { isApiRecord } from "./responseFields";

/** Selection reads several history tables, so allow more than the default. */
const STATION_TIMEOUT_MS = 30_000;

/** Music that a personal station may play. */
export type StationSourceMode = "LIBRARY" | "ALL";

/** One listener's station tuning. */
export interface StationSettings {
    /** 0 favors discoveries and 100 favors familiar songs. */
    familiarity: number;
    /** 0 is calm and 100 is energetic. Null means any energy. */
    energy: number | null;
    sources: StationSourceMode;
}

/** A song reported to the station by its stable identity. */
export interface StationTrackRef {
    source: "library" | "tidal" | "youtube";
    id: string;
}

/** One refill request. Lists are in play order, newest last. */
export interface StationBatchRequest {
    limit: number;
    recentTracks: StationTrackRef[];
    recentArtists: string[];
}

/** One batch of station songs in play order. */
export interface StationBatch {
    tracks: Track[];
    /** True when no eligible song is left. */
    exhausted: boolean;
    /** Source setting that the server applied. Null when it does not say. */
    sources: StationSourceMode | null;
}

const isPercent = (value: unknown): value is number =>
    typeof value === "number" && value >= 0 && value <= 100;

const isSourceMode = (value: unknown): value is StationSourceMode =>
    value === "LIBRARY" || value === "ALL";

function parseSettings(value: unknown): StationSettings {
    if (
        !isApiRecord(value) ||
        !isPercent(value.familiarity) ||
        !(value.energy === null || isPercent(value.energy)) ||
        !isSourceMode(value.sources)
    ) {
        throw new Error("Invalid station settings response");
    }
    const { familiarity, energy, sources } = value;
    return { familiarity, energy, sources };
}

function parseBatch(value: unknown): StationBatch {
    if (!isApiRecord(value) || !Array.isArray(value.tracks)) {
        throw new Error("Invalid station response");
    }
    return {
        tracks: value.tracks.filter(isRadioTrack),
        exhausted: value.exhausted === true,
        sources: isSourceMode(value.sources) ? value.sources : null,
    };
}

/** Add personal-station operations to an API client base class. */
export function WithStation<TBase extends ApiClientConstructor>(Base: TBase) {
    abstract class StationApi extends Base {
        async getStationSettings(
            signal?: AbortSignal,
        ): Promise<StationSettings> {
            return parseSettings(
                await this.request<unknown>("/station/personal/settings", {
                    signal,
                }),
            );
        }

        async saveStationSettings(
            settings: StationSettings,
        ): Promise<StationSettings> {
            return parseSettings(
                await this.request<unknown>("/station/personal/settings", {
                    method: "PUT",
                    body: JSON.stringify(settings),
                }),
            );
        }

        async getNextStationTracks(
            request: StationBatchRequest,
            signal?: AbortSignal,
        ): Promise<StationBatch> {
            return parseBatch(
                await this.request<unknown>("/station/personal/next", {
                    method: "POST",
                    body: JSON.stringify(request),
                    timeoutMs: STATION_TIMEOUT_MS,
                    signal,
                }),
            );
        }
    }
    return StationApi;
}
