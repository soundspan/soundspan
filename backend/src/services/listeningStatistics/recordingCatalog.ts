import type { Prisma } from "@prisma/client";
import { chunkArray } from "../../utils/async";
import { TRACK_VISIBLE_WHERE } from "../../utils/librarySorting";
import type { PlaybackAvailability } from "../playbackBlock";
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

/** A listener's copies while they load, and what the listener can stream. */
interface CopyStore {
    copies: Map<string, RecordingCopy>;
    availability: PlaybackAvailability;
}

/**
 * Every copy that a listener played, the library and provider copies that can
 * replace one, and what links copies together. A deleted track carries the
 * latest metadata its plays recorded, whatever the period, so corrections win.
 */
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
    { copies, availability }: CopyStore,
    trackIds: Iterable<string>,
): Promise<void> {
    const rows = await loadInBatches(trackIds, (batch) =>
        client.track.findMany({
            where: { id: { in: batch } },
            select: LIBRARY_COPY_SELECT,
        }),
    );
    for (const row of rows) {
        const copy = toLibraryCopy(row, availability);
        copies.set(copy.key, copy);
    }
}

async function addTidalCopies(
    client: CatalogClient,
    { copies, availability }: CopyStore,
    {
        tidalRowIds,
        tidalTrackIds,
    }: Pick<WantedTracks, "tidalRowIds" | "tidalTrackIds">,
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
        copies.set(key, toProviderCopy(key, "tidal", row, availability));
    }
    return keys;
}

async function addYoutubeCopies(
    client: CatalogClient,
    { copies, availability }: CopyStore,
    {
        youtubeRowIds,
        youtubeVideoIds,
    }: Pick<WantedTracks, "youtubeRowIds" | "youtubeVideoIds">,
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
        copies.set(key, toProviderCopy(key, "youtube", row, availability));
    }
    return keys;
}

const MAPPING_SELECT = {
    trackId: true,
    trackTidalId: true,
    trackYtMusicId: true,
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

function unloadedIds(
    rowIds: ReadonlyArray<string | null>,
    loaded: ReadonlyMap<string, string>,
): Set<string> {
    return new Set(rowIds.filter(isPresent).filter((id) => !loaded.has(id)));
}

/**
 * Adds the provider rows that trusted mappings link to a played copy. The
 * listener may never have played them, but can when the service is connected.
 */
async function addMappedProviderCopies(
    client: CatalogClient,
    store: CopyStore,
    mappings: readonly MappingRow[],
    loaded: Pick<RecordingCatalog, "tidalKeys" | "youtubeKeys">,
): Promise<void> {
    const { providers } = store.availability;
    if (providers.tidal) {
        const rowIds = mappings.map((row) => row.trackTidalId);
        await addTidalCopies(client, store, {
            tidalRowIds: unloadedIds(rowIds, loaded.tidalKeys),
            tidalTrackIds: new Set(),
        });
    }
    if (providers.youtube) {
        const rowIds = mappings.map((row) => row.trackYtMusicId);
        await addYoutubeCopies(client, store, {
            youtubeRowIds: unloadedIds(rowIds, loaded.youtubeKeys),
            youtubeVideoIds: new Set(),
        });
    }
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

/** Loads the visible tracks among those that match one batched condition. */
async function addVisibleCopies<Id>(
    client: CatalogClient,
    store: CopyStore,
    ids: ReadonlySet<Id>,
    matching: (batch: Id[]) => Prisma.TrackWhereInput,
): Promise<void> {
    const rows = await loadInBatches(ids, (batch) =>
        client.track.findMany({
            where: { ...TRACK_VISIBLE_WHERE, ...matching(batch) },
            select: { id: true },
        }),
    );
    const missing = rows
        .map(({ id }) => id)
        .filter(
            (trackId) =>
                !store.copies.has(playTrackKey({ source: "local", trackId })),
        );
    await addLibraryCopies(client, store, new Set(missing));
}

/**
 * Adds visible library copies that share a MusicBrainz recording id or an
 * audio hash with a copy already loaded, and peer copies that federation
 * linked to one. They let a replaced edition play, and
 * join copies that only an unplayed one connects.
 */
async function addLibraryAlternatives(
    client: CatalogClient,
    store: CopyStore,
): Promise<void> {
    const loaded = [...store.copies.values()];
    const mbids = new Set(
        loaded.map((copy) => copy.recordingMbid).filter(isPresent),
    );
    const hashes = new Set(
        loaded.map((copy) => copy.audioHash).filter(isPresent),
    );
    await addVisibleCopies(client, store, mbids, (batch) => ({
        recordingMbid: { in: batch },
    }));
    await addVisibleCopies(client, store, hashes, (batch) => ({
        audioHash: { in: batch },
    }));
    const trackIds = new Set(
        [...store.copies.keys()].flatMap((key) => {
            const track = parsePlayTrackKey(key);
            return track?.source === "local" ? [track.trackId] : [];
        }),
    );
    await addVisibleCopies(client, store, trackIds, (batch) => ({
        dedupOfTrackId: { in: batch },
    }));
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
    availability: PlaybackAvailability,
): Promise<RecordingCatalog> {
    const wanted = collectWantedTracks(tallies);
    const copies = new Map<string, RecordingCopy>();
    const store = { copies, availability };
    await addLibraryCopies(client, store, wanted.trackIds);
    const tidalKeys = await addTidalCopies(client, store, wanted);
    const youtubeKeys = await addYoutubeCopies(client, store, wanted);
    const mappings = await loadMappings(
        client,
        wanted.trackIds,
        tidalKeys.keys(),
        youtubeKeys.keys(),
    );
    await addMappedProviderCopies(client, store, mappings, {
        tidalKeys,
        youtubeKeys,
    });
    await addLibraryCopies(client, store, linkedTrackIds(copies, mappings));
    await addLibraryAlternatives(client, store);
    addGoneCopies(copies, tallies.gone);
    return {
        copies,
        mappedKeys: mappings.map(toMappedKeys),
        tidalKeys,
        youtubeKeys,
    };
}
