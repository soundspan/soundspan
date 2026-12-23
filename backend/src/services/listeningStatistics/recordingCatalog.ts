import type { Prisma } from "@prisma/client";
import { chunkArray } from "../../utils/async";
import { TRACK_VISIBLE_WHERE } from "../../utils/librarySorting";
import type { PlaybackAvailability } from "../playbackBlock";
import {
    collectWantedTracks,
    libraryTrackIds,
    linkedTrackIds,
    MAPPING_SELECT,
    mappedProviderRowIds,
    missingTrackIds,
    recordingIdentities,
    toGoneCopies,
    toMappedKeys,
    toTidalCopies,
    toYoutubeCopies,
    type MappingRow,
    type ProviderCopy,
    type WantedTracks,
} from "./catalogLinks";
import type { PlayTallies } from "./playTallies";
import type { RecordingCopy } from "./recordingCopy";
import { LIBRARY_COPY_SELECT, toLibraryCopy } from "./recordingCopyMapping";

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
 * replace one, and what links copies together.
 */
export interface RecordingCatalog {
    copies: Map<string, RecordingCopy>;
    /** Track keys that one trusted provider mapping links. */
    mappedKeys: string[][];
    /** Track keys by provider row id. */
    tidalKeys: Map<string, string>;
    youtubeKeys: Map<string, string>;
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

function addProviderCopies(
    copies: Map<string, RecordingCopy>,
    added: readonly ProviderCopy[],
): Map<string, string> {
    for (const { copy } of added) copies.set(copy.key, copy);
    return new Map(added.map(({ rowId, copy }) => [rowId, copy.key]));
}

async function addTidalCopies(
    client: CatalogClient,
    { copies, availability }: CopyStore,
    rowIds: ReadonlySet<string>,
    tidalTrackIds: WantedTracks["tidalTrackIds"] = new Set(),
): Promise<Map<string, string>> {
    const load = (where: Prisma.TrackTidalWhereInput) =>
        client.trackTidal.findMany({
            where,
            select: {
                id: true,
                tidalId: true,
                title: true,
                artist: true,
                album: true,
            },
        });
    const rows = [
        ...(await loadInBatches(rowIds, (batch) =>
            load({ id: { in: batch } }),
        )),
        ...(await loadInBatches(tidalTrackIds, (batch) =>
            load({ tidalId: { in: batch } }),
        )),
    ];
    return addProviderCopies(copies, toTidalCopies(rows, availability));
}

async function addYoutubeCopies(
    client: CatalogClient,
    { copies, availability }: CopyStore,
    rowIds: ReadonlySet<string>,
    videoIds: WantedTracks["youtubeVideoIds"] = new Set(),
): Promise<Map<string, string>> {
    const load = (where: Prisma.TrackYtMusicWhereInput) =>
        client.trackYtMusic.findMany({
            where,
            select: {
                id: true,
                videoId: true,
                title: true,
                artist: true,
                album: true,
            },
        });
    const rows = [
        ...(await loadInBatches(rowIds, (batch) =>
            load({ id: { in: batch } }),
        )),
        ...(await loadInBatches(videoIds, (batch) =>
            load({ videoId: { in: batch } }),
        )),
    ];
    return addProviderCopies(copies, toYoutubeCopies(rows, availability));
}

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
    const found = rows.map(({ id }) => id);
    await addLibraryCopies(client, store, missingTrackIds(store.copies, found));
}

/**
 * Adds visible library copies that share a MusicBrainz recording id or an
 * audio hash with a copy already loaded, and peer copies that federation
 * linked to one. They let a replaced edition play, and join copies that only
 * an unplayed one connects.
 */
async function addLibraryAlternatives(
    client: CatalogClient,
    store: CopyStore,
): Promise<void> {
    const { mbids, hashes } = recordingIdentities(store.copies);
    await addVisibleCopies(client, store, mbids, (batch) => ({
        recordingMbid: { in: batch },
    }));
    await addVisibleCopies(client, store, hashes, (batch) => ({
        audioHash: { in: batch },
    }));
    const trackIds = libraryTrackIds(store.copies);
    await addVisibleCopies(client, store, trackIds, (batch) => ({
        dedupOfTrackId: { in: batch },
    }));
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
    const tidalKeys = await addTidalCopies(
        client,
        store,
        wanted.tidalRowIds,
        wanted.tidalTrackIds,
    );
    const youtubeKeys = await addYoutubeCopies(
        client,
        store,
        wanted.youtubeRowIds,
        wanted.youtubeVideoIds,
    );
    const mappings = await loadMappings(
        client,
        wanted.trackIds,
        tidalKeys.keys(),
        youtubeKeys.keys(),
    );
    // The listener may never have played these, but can play them now.
    const mapped = mappedProviderRowIds(
        mappings,
        { tidalKeys, youtubeKeys },
        availability,
    );
    await addTidalCopies(client, store, mapped.tidalRowIds);
    await addYoutubeCopies(client, store, mapped.youtubeRowIds);
    await addLibraryCopies(client, store, linkedTrackIds(copies, mappings));
    await addLibraryAlternatives(client, store);
    for (const copy of toGoneCopies(copies, tallies.gone)) {
        copies.set(copy.key, copy);
    }
    return {
        copies,
        mappedKeys: mappings.map(toMappedKeys),
        tidalKeys,
        youtubeKeys,
    };
}
