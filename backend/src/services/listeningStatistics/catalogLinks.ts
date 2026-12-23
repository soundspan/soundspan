/**
 * catalogLinks — pure decisions behind the recording catalog: which rows a
 * history needs, how loaded rows become copies, and what links them. The
 * loaders in `recordingCatalog.ts` only fetch what these functions ask for.
 */
import type { Prisma } from "@prisma/client";
import type { PlaybackAvailability } from "../playbackBlock";
import { parsePlayTrackKey, playTrackKey } from "../playTrackKey";
import type { GoneTrackTally, PlayTallies } from "./playTallies";
import type { RecordingCopy } from "./recordingCopy";
import {
    toGoneCopy,
    toProviderCopy,
    type ProviderRow,
} from "./recordingCopyMapping";

type Copies = ReadonlyMap<string, RecordingCopy>;

/** Rows to load for a history. */
export interface WantedTracks {
    trackIds: Set<string>;
    tidalRowIds: Set<string>;
    youtubeRowIds: Set<string>;
    tidalTrackIds: Set<number>;
    youtubeVideoIds: Set<string>;
}

/** Columns that tell which tracks a provider mapping links. */
export const MAPPING_SELECT = {
    trackId: true,
    trackTidalId: true,
    trackYtMusicId: true,
    trackTidal: { select: { tidalId: true } },
    trackYtMusic: { select: { videoId: true } },
} satisfies Prisma.TrackMappingSelect;

export type MappingRow = Prisma.TrackMappingGetPayload<{
    select: typeof MAPPING_SELECT;
}>;

/** A provider copy with the id of its row, by which plays refer to it. */
export interface ProviderCopy {
    rowId: string;
    copy: RecordingCopy;
}

function isPresent<T>(value: T | null): value is T {
    return value !== null;
}

const libraryKey = (trackId: string) =>
    playTrackKey({ source: "local", trackId });

function libraryTrackId(key: string): string | null {
    const track = parsePlayTrackKey(key);
    return track?.source === "local" ? track.trackId : null;
}

/** Collects row ids, plus the provider ids that deleted rows were known by. */
export function collectWantedTracks({
    stored,
    gone,
}: PlayTallies): WantedTracks {
    const recorded = gone
        .map(({ trackKey }) => (trackKey ? parsePlayTrackKey(trackKey) : null))
        .filter(isPresent);
    return {
        trackIds: new Set([
            ...stored.map(({ trackId }) => trackId).filter(isPresent),
            ...recorded.flatMap((track) =>
                track.source === "local" ? [track.trackId] : [],
            ),
        ]),
        tidalRowIds: new Set(
            stored.map(({ trackTidalId }) => trackTidalId).filter(isPresent),
        ),
        youtubeRowIds: new Set(
            stored
                .map(({ trackYtMusicId }) => trackYtMusicId)
                .filter(isPresent),
        ),
        tidalTrackIds: new Set(
            recorded.flatMap((track) =>
                track.source === "tidal" ? [track.tidalTrackId] : [],
            ),
        ),
        youtubeVideoIds: new Set(
            recorded.flatMap((track) =>
                track.source === "youtube" ? [track.youtubeVideoId] : [],
            ),
        ),
    };
}

/** Builds the copies behind stored TIDAL rows. */
export function toTidalCopies(
    rows: ReadonlyArray<ProviderRow & { id: string; tidalId: number }>,
    availability: PlaybackAvailability,
): ProviderCopy[] {
    return rows.map((row) => {
        const key = playTrackKey({
            source: "tidal",
            tidalTrackId: row.tidalId,
        });
        const copy = toProviderCopy(key, "tidal", row, availability);
        return { rowId: row.id, copy };
    });
}

/** Builds the copies behind stored YouTube Music rows. */
export function toYoutubeCopies(
    rows: ReadonlyArray<ProviderRow & { id: string; videoId: string }>,
    availability: PlaybackAvailability,
): ProviderCopy[] {
    return rows.map((row) => {
        const key = playTrackKey({
            source: "youtube",
            youtubeVideoId: row.videoId,
        });
        const copy = toProviderCopy(key, "youtube", row, availability);
        return { rowId: row.id, copy };
    });
}

/** Lists the keys of the tracks that one mapping links. */
export function toMappedKeys(row: MappingRow): string[] {
    const { trackId, trackTidal, trackYtMusic } = row;
    const keys: string[] = [];
    if (trackId) keys.push(libraryKey(trackId));
    if (trackTidal) {
        const { tidalId: tidalTrackId } = trackTidal;
        keys.push(playTrackKey({ source: "tidal", tidalTrackId }));
    }
    if (trackYtMusic) {
        const { videoId: youtubeVideoId } = trackYtMusic;
        keys.push(playTrackKey({ source: "youtube", youtubeVideoId }));
    }
    return keys;
}

/**
 * Lists the mapped provider rows that are not loaded yet, for the services
 * that the listener has connected.
 */
export function mappedProviderRowIds(
    mappings: readonly MappingRow[],
    loaded: {
        tidalKeys: ReadonlyMap<string, string>;
        youtubeKeys: ReadonlyMap<string, string>;
    },
    { providers }: Pick<PlaybackAvailability, "providers">,
): Pick<WantedTracks, "tidalRowIds" | "youtubeRowIds"> {
    const tidalRowIds = mappings
        .map((row) => row.trackTidalId)
        .filter(isPresent)
        .filter((id) => providers.tidal && !loaded.tidalKeys.has(id));
    const youtubeRowIds = mappings
        .map((row) => row.trackYtMusicId)
        .filter(isPresent)
        .filter((id) => providers.youtube && !loaded.youtubeKeys.has(id));
    return {
        tidalRowIds: new Set(tidalRowIds),
        youtubeRowIds: new Set(youtubeRowIds),
    };
}

/** Keeps the library tracks that have no copy yet. */
export function missingTrackIds(
    copies: Copies,
    trackIds: Iterable<string>,
): Set<string> {
    return new Set(
        [...trackIds].filter((trackId) => !copies.has(libraryKey(trackId))),
    );
}

/** Library tracks that a played copy links to but the listener never played. */
export function linkedTrackIds(
    copies: Copies,
    mappings: readonly MappingRow[],
): Set<string> {
    const mapped = mappings.map(({ trackId }) => trackId);
    const originals = [...copies.values()].map(({ dedupOfKey }) =>
        dedupOfKey ? libraryTrackId(dedupOfKey) : null,
    );
    return missingTrackIds(copies, [...mapped, ...originals].filter(isPresent));
}

/** Collects the ids that other copies of the same recordings would share. */
export function recordingIdentities(copies: Copies): {
    mbids: Set<string>;
    hashes: Set<string>;
} {
    const loaded = [...copies.values()];
    return {
        mbids: new Set(
            loaded.map((copy) => copy.recordingMbid).filter(isPresent),
        ),
        hashes: new Set(loaded.map((copy) => copy.audioHash).filter(isPresent)),
    };
}

/** Lists the library tracks among the copies. */
export function libraryTrackIds(copies: Copies): Set<string> {
    return new Set([...copies.keys()].map(libraryTrackId).filter(isPresent));
}

/**
 * Describes deleted tracks that no loaded copy replaced. Each carries the
 * latest metadata its plays recorded, whatever the period, so corrections win.
 */
export function toGoneCopies(
    copies: Copies,
    gone: readonly GoneTrackTally[],
): RecordingCopy[] {
    const latest = new Map<string, GoneTrackTally>();
    for (const tally of gone) {
        if (!tally.trackKey || copies.has(tally.trackKey)) continue;
        const known = latest.get(tally.trackKey);
        if (!known || tally.lastPlayedAt > known.lastPlayedAt) {
            latest.set(tally.trackKey, tally);
        }
    }
    return [...latest].map(([key, tally]) => toGoneCopy(key, tally));
}
