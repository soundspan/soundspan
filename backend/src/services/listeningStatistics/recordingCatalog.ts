import type { Prisma } from "@prisma/client";
import { chunkArray } from "../../utils/async";
import { parsePlayTrackKey, playTrackKey } from "../playTrackKey";
import type { GoneTrackTally, PlayTallies } from "./playTallies";
import type { RecordingCopy } from "./recordingCopy";
import {
    LIBRARY_COPY_SELECT,
    toGoneCopy,
    toLibraryCopy,
    toProviderCopy,
} from "./recordingCopyMapping";

const ID_BATCH_SIZE = 5_000;
/** Mappings below this confidence can link a different version of a song. */
const MIN_SAME_RECORDING_CONFIDENCE = 0.9;

type CatalogClient = Pick<
    Prisma.TransactionClient,
    "track" | "trackTidal" | "trackYtMusic" | "trackMapping"
>;

/** Every copy that a listener played, and what links copies together. */
export interface RecordingCatalog {
    copies: Map<string, RecordingCopy>;
    /** Track keys that one trusted provider mapping links. */
    mappedKeys: string[][];
    /** Track keys by provider row id. */
    tidalKeys: Map<string, string>;
    youtubeKeys: Map<string, string>;
}

interface WantedTracks {
    trackIds: Set<string>;
    tidalRowIds: Set<string>;
    youtubeRowIds: Set<string>;
    tidalTrackIds: Set<number>;
    youtubeVideoIds: Set<string>;
}

function isPresent<T>(value: T | null): value is T {
    return value !== null;
}

/** Collects row ids, plus the provider ids that deleted rows were known by. */
function collectWantedTracks({ stored, gone }: PlayTallies): WantedTracks {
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

async function loadInBatches<Id, Row>(
    ids: Iterable<Id>,
    load: (batch: Id[]) => Promise<Row[]>,
): Promise<Row[]> {
    const rows: Row[] = [];
    for (const batch of chunkArray([...ids], ID_BATCH_SIZE)) {
        for (const row of await load(batch)) rows.push(row);
    }
    return rows;
}

async function addLibraryCopies(
    client: CatalogClient,
    copies: Map<string, RecordingCopy>,
    trackIds: Iterable<string>,
): Promise<void> {
    const rows = await loadInBatches(trackIds, (batch) =>
        client.track.findMany({
            where: { id: { in: batch } },
            select: LIBRARY_COPY_SELECT,
        }),
    );
    for (const row of rows) {
        const copy = toLibraryCopy(row);
        copies.set(copy.key, copy);
    }
}

async function addTidalCopies(
    client: CatalogClient,
    copies: Map<string, RecordingCopy>,
    { tidalRowIds, tidalTrackIds }: WantedTracks,
): Promise<Map<string, string>> {
    const select = {
        id: true,
        tidalId: true,
        title: true,
        artist: true,
        album: true,
    } as const;
    const rows = [
        ...(await loadInBatches(tidalRowIds, (batch) =>
            client.trackTidal.findMany({
                where: { id: { in: batch } },
                select,
            }),
        )),
        ...(await loadInBatches(tidalTrackIds, (batch) =>
            client.trackTidal.findMany({
                where: { tidalId: { in: batch } },
                select,
            }),
        )),
    ];
    const keys = new Map<string, string>();
    for (const row of rows) {
        const key = playTrackKey({
            source: "tidal",
            tidalTrackId: row.tidalId,
        });
        keys.set(row.id, key);
        copies.set(key, toProviderCopy(key, "tidal", row));
    }
    return keys;
}

async function addYoutubeCopies(
    client: CatalogClient,
    copies: Map<string, RecordingCopy>,
    { youtubeRowIds, youtubeVideoIds }: WantedTracks,
): Promise<Map<string, string>> {
    const select = {
        id: true,
        videoId: true,
        title: true,
        artist: true,
        album: true,
    } as const;
    const rows = [
        ...(await loadInBatches(youtubeRowIds, (batch) =>
            client.trackYtMusic.findMany({
                where: { id: { in: batch } },
                select,
            }),
        )),
        ...(await loadInBatches(youtubeVideoIds, (batch) =>
            client.trackYtMusic.findMany({
                where: { videoId: { in: batch } },
                select,
            }),
        )),
    ];
    const keys = new Map<string, string>();
    for (const row of rows) {
        const key = playTrackKey({
            source: "youtube",
            youtubeVideoId: row.videoId,
        });
        keys.set(row.id, key);
        copies.set(key, toProviderCopy(key, "youtube", row));
    }
    return keys;
}

const MAPPING_SELECT = {
    trackId: true,
    trackTidal: { select: { tidalId: true } },
    trackYtMusic: { select: { videoId: true } },
} satisfies Prisma.TrackMappingSelect;

type MappingRow = Prisma.TrackMappingGetPayload<{
    select: typeof MAPPING_SELECT;
}>;

async function loadMappings(
    client: CatalogClient,
    trackIds: Iterable<string>,
    tidalRowIds: Iterable<string>,
    youtubeRowIds: Iterable<string>,
): Promise<MappingRow[]> {
    const load = (link: Prisma.TrackMappingWhereInput) =>
        client.trackMapping.findMany({
            where: {
                stale: false,
                confidence: { gte: MIN_SAME_RECORDING_CONFIDENCE },
                ...link,
            },
            select: MAPPING_SELECT,
        });
    return [
        ...(await loadInBatches(trackIds, (batch) =>
            load({ trackId: { in: batch } }),
        )),
        ...(await loadInBatches(tidalRowIds, (batch) =>
            load({ trackTidalId: { in: batch } }),
        )),
        ...(await loadInBatches(youtubeRowIds, (batch) =>
            load({ trackYtMusicId: { in: batch } }),
        )),
    ];
}

function toMappedKeys(row: MappingRow): string[] {
    const { trackId, trackTidal, trackYtMusic } = row;
    const keys: string[] = [];
    if (trackId) keys.push(playTrackKey({ source: "local", trackId }));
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

/** Library tracks that a played copy links to but the listener never played. */
function linkedTrackIds(
    copies: ReadonlyMap<string, RecordingCopy>,
    mappings: readonly MappingRow[],
): Set<string> {
    const linked = new Set<string>();
    for (const { trackId } of mappings) if (trackId) linked.add(trackId);
    for (const { dedupOfKey } of copies.values()) {
        const track = dedupOfKey && parsePlayTrackKey(dedupOfKey);
        if (track && track.source === "local") linked.add(track.trackId);
    }
    for (const trackId of linked) {
        const key = playTrackKey({ source: "local", trackId });
        if (copies.has(key)) linked.delete(trackId);
    }
    return linked;
}

function addGoneCopies(
    copies: Map<string, RecordingCopy>,
    gone: readonly GoneTrackTally[],
): void {
    const latest = new Map<string, GoneTrackTally>();
    for (const tally of gone) {
        if (!tally.trackKey || copies.has(tally.trackKey)) continue;
        const known = latest.get(tally.trackKey);
        if (!known || tally.lastPlayedAt > known.lastPlayedAt) {
            latest.set(tally.trackKey, tally);
        }
    }
    for (const [key, tally] of latest) copies.set(key, toGoneCopy(key, tally));
}

/** Loads the copies behind a listener's whole history, in batches of ids. */
export async function loadRecordingCatalog(
    client: CatalogClient,
    tallies: PlayTallies,
): Promise<RecordingCatalog> {
    const wanted = collectWantedTracks(tallies);
    const copies = new Map<string, RecordingCopy>();
    await addLibraryCopies(client, copies, wanted.trackIds);
    const tidalKeys = await addTidalCopies(client, copies, wanted);
    const youtubeKeys = await addYoutubeCopies(client, copies, wanted);
    const mappings = await loadMappings(
        client,
        wanted.trackIds,
        tidalKeys.keys(),
        youtubeKeys.keys(),
    );
    await addLibraryCopies(client, copies, linkedTrackIds(copies, mappings));
    addGoneCopies(copies, tallies.gone);
    return {
        copies,
        mappedKeys: mappings.map(toMappedKeys),
        tidalKeys,
        youtubeKeys,
    };
}
