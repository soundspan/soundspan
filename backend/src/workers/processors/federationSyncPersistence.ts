import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { MAX_PAGE_ITEMS } from "../../services/federationClient";
import type {
    AlbumEnvelope,
    ArtistEnvelope,
    RemoteAlbumRow,
    RemoteArtistRow,
    RemoteTrackRow,
    TrackEnvelope,
} from "./federationSyncPage";
import { syncedFederationTrackValues } from "./federationSyncTrackValues";

/** Only the three catalog page statements have access to this transaction surface. */
export type FederationPageWriteClient = Pick<
    Prisma.TransactionClient,
    "$queryRaw"
>;

const identity = z.object({
    id: z.string().min(1),
    remoteId: z.string().min(1),
    peerId: z.string().min(1),
});
const storedArtist = identity.extend({ mbid: z.string().min(1) });
const storedAlbum = identity.extend({
    rgMbid: z.string().min(1),
    artistId: z.string().min(1),
});
const storedTrack = identity.extend({ audioHash: z.string().nullable() });
type PageInput = { item: { id: string } };

function serializedPayload<Input extends PageInput>(
    rows: readonly Input[],
    fields: (row: Input) => object,
): string[] {
    if (rows.length > MAX_PAGE_ITEMS)
        throw new RangeError("Federation page exceeded the item bound");
    const keys = new Set<string>();
    return rows.map((row) => {
        if (keys.has(row.item.id))
            throw new Error("Duplicate federation page identity");
        keys.add(row.item.id);
        return JSON.stringify(fields(row));
    });
}

// ON CONFLICT can keep a row inserted after preload. RETURNING order is unspecified.
function confirmedRows<Row extends z.infer<typeof identity>>(
    peerId: string,
    rows: readonly PageInput[],
    returned: unknown,
    schema: z.ZodType<Row>,
): Omit<Row, "peerId">[] {
    if (!Array.isArray(returned) || returned.length !== rows.length)
        throw new Error("Invalid federation page result");
    const byRemoteId = new Map<string, Omit<Row, "peerId">>();
    const localIds = new Set<string>();
    for (const value of returned) {
        const parsed = schema.safeParse(value);
        if (!parsed.success || parsed.data.peerId !== peerId)
            throw new Error("Invalid federation page result");
        const { peerId: _peerId, ...row } = parsed.data;
        if (localIds.has(row.id) || byRemoteId.has(row.remoteId))
            throw new Error("Invalid federation page result");
        localIds.add(row.id);
        byRemoteId.set(row.remoteId, row);
    }
    return rows.map(({ item }) => {
        const row = byRemoteId.get(item.id);
        if (!row) throw new Error("Invalid federation page result");
        return row;
    });
}

/** Upserts one bounded artist page through one parameter-bound statement. */
export async function upsertFederationArtistPage(
    transaction: FederationPageWriteClient,
    peerId: string,
    rows: readonly {
        item: ArtistEnvelope;
        mbid: string;
        existingId?: string;
    }[],
): Promise<RemoteArtistRow[]> {
    if (rows.length === 0) return [];
    const payload = serializedPayload(rows, ({ item, mbid, existingId }) => ({
        id: existingId ?? `fed:${randomUUID()}`,
        peerId,
        remoteId: item.id,
        mbid,
        name: item.attributes.name,
        normalizedName: item.attributes.normalizedName,
        lastSynced: new Date(item.updatedAt).toISOString(),
    }));
    const stored = await transaction.$queryRaw<unknown>`
        WITH input AS (
            SELECT raw::jsonb AS value
            FROM unnest(${payload}::text[]) AS serialized(raw)
        )
        INSERT INTO "Artist" AS target
            (id, "peerId", "remoteId", mbid, name, "normalizedName",
             "lastSynced", "updatedAt")
        SELECT value->>'id', value->>'peerId', value->>'remoteId',
               value->>'mbid', value->>'name', value->>'normalizedName',
               (value->>'lastSynced')::timestamp(3), NOW()
        FROM input
        ON CONFLICT ("peerId", "remoteId") DO UPDATE SET
            name = EXCLUDED.name,
            "normalizedName" = EXCLUDED."normalizedName",
            "lastSynced" = EXCLUDED."lastSynced",
            "updatedAt" = NOW()
        RETURNING id, "peerId", "remoteId", mbid
    `;
    return confirmedRows(peerId, rows, stored, storedArtist);
}

/** Upserts one bounded album page through one parameter-bound statement. */
export async function upsertFederationAlbumPage(
    transaction: FederationPageWriteClient,
    peerId: string,
    rows: readonly {
        item: AlbumEnvelope;
        artistId: string;
        rgMbid: string;
        existingId?: string;
    }[],
): Promise<RemoteAlbumRow[]> {
    if (rows.length === 0) return [];
    const payload = serializedPayload(
        rows,
        ({ item, artistId, rgMbid, existingId }) => ({
            id: existingId ?? `fed:${randomUUID()}`,
            peerId,
            remoteId: item.id,
            artistId,
            rgMbid,
            title: item.attributes.title,
            year: item.attributes.year,
            primaryType: item.attributes.primaryType,
            lastSynced: new Date(item.updatedAt).toISOString(),
        }),
    );
    const stored = await transaction.$queryRaw<unknown>`
        WITH input AS (
            SELECT raw::jsonb AS value
            FROM unnest(${payload}::text[]) AS serialized(raw)
        )
        INSERT INTO "Album" AS target
            (id, "peerId", "remoteId", "artistId", "rgMbid", title, year,
             "primaryType", location, "lastSynced", "updatedAt")
        SELECT value->>'id', value->>'peerId', value->>'remoteId',
               value->>'artistId', value->>'rgMbid', value->>'title',
               (value->>'year')::integer, value->>'primaryType',
               'FEDERATED', (value->>'lastSynced')::timestamp(3), NOW()
        FROM input
        ON CONFLICT ("peerId", "remoteId") DO UPDATE SET
            "artistId" = EXCLUDED."artistId",
            title = EXCLUDED.title,
            year = EXCLUDED.year,
            "primaryType" = EXCLUDED."primaryType",
            "lastSynced" = EXCLUDED."lastSynced",
            "updatedAt" = NOW()
        RETURNING id, "peerId", "remoteId", "artistId", "rgMbid"
    `;
    return confirmedRows(peerId, rows, stored, storedAlbum);
}

// Look up a conflicting input row once for all optional features. An omitted
// field preserves its stored value. An explicit null clears that value.
const TRACK_UPSERT = Prisma.sql`
        INSERT INTO "Track" AS target
            (id, "peerId", "remoteId", "albumId", title, "discNo", "trackNo",
             duration, mime, "fileSize", "fileModified", origin, "filePath",
             "removedAt", "recordingMbid", isrc, "audioHash", bpm, "beatsCount",
             key, "keyScale", "keyStrength", energy, loudness, "loudnessLufs",
             "truePeakDb", "dynamicRange", danceability, valence, arousal,
             instrumentalness, acousticness, speechiness, "moodHappy", "moodSad",
             "moodRelaxed", "moodAggressive", "moodParty", "moodAcoustic",
             "moodElectronic", "danceabilityMl", "moodTags", "essentiaGenres",
             "lastfmTags", "updatedAt")
        SELECT value->>'id', value->>'peerId', value->>'remoteId',
               value->>'albumId', value->>'title', (value->>'discNo')::integer,
               (value->>'trackNo')::integer, (value->>'duration')::integer,
               value->>'mime', (value->>'fileSize')::integer,
               (value->>'fileModified')::timestamp(3), 'FEDERATED', NULL, NULL,
               value->>'recordingMbid', value->>'isrc', value->>'audioHash',
               (value->>'bpm')::double precision, (value->>'beatsCount')::integer,
               value->>'key', value->>'keyScale',
               (value->>'keyStrength')::double precision,
               (value->>'energy')::double precision,
               (value->>'loudness')::double precision,
               (value->>'loudnessLufs')::double precision,
               (value->>'truePeakDb')::double precision,
               (value->>'dynamicRange')::double precision,
               (value->>'danceability')::double precision,
               (value->>'valence')::double precision,
               (value->>'arousal')::double precision,
               (value->>'instrumentalness')::double precision,
               (value->>'acousticness')::double precision,
               (value->>'speechiness')::double precision,
               (value->>'moodHappy')::double precision,
               (value->>'moodSad')::double precision,
               (value->>'moodRelaxed')::double precision,
               (value->>'moodAggressive')::double precision,
               (value->>'moodParty')::double precision,
               (value->>'moodAcoustic')::double precision,
               (value->>'moodElectronic')::double precision,
               (value->>'danceabilityMl')::double precision,
               ARRAY(SELECT jsonb_array_elements_text(value->'moodTags')),
               ARRAY(SELECT jsonb_array_elements_text(value->'essentiaGenres')),
               ARRAY(SELECT jsonb_array_elements_text(value->'lastfmTags')), NOW()
        FROM input
        ON CONFLICT ("peerId", "remoteId") DO UPDATE SET
            "albumId" = EXCLUDED."albumId", title = EXCLUDED.title,
            "discNo" = EXCLUDED."discNo", "trackNo" = EXCLUDED."trackNo",
            duration = EXCLUDED.duration, mime = EXCLUDED.mime,
            "fileSize" = EXCLUDED."fileSize", "fileModified" = EXCLUDED."fileModified",
            "recordingMbid" = EXCLUDED."recordingMbid", isrc = EXCLUDED.isrc,
            "audioHash" = EXCLUDED."audioHash",
            (bpm, "beatsCount", key, "keyScale", "keyStrength", energy,
             loudness, "loudnessLufs", "truePeakDb", "dynamicRange",
             danceability, valence, arousal, instrumentalness, acousticness,
             speechiness, "moodHappy", "moodSad", "moodRelaxed",
             "moodAggressive", "moodParty", "moodAcoustic", "moodElectronic",
             "danceabilityMl") = (
                SELECT CASE WHEN value ? 'bpm' THEN EXCLUDED.bpm ELSE target.bpm END,
                       CASE WHEN value ? 'beatsCount' THEN EXCLUDED."beatsCount" ELSE target."beatsCount" END,
                       CASE WHEN value ? 'key' THEN EXCLUDED.key ELSE target.key END,
                       CASE WHEN value ? 'keyScale' THEN EXCLUDED."keyScale" ELSE target."keyScale" END,
                       CASE WHEN value ? 'keyStrength' THEN EXCLUDED."keyStrength" ELSE target."keyStrength" END,
                       CASE WHEN value ? 'energy' THEN EXCLUDED.energy ELSE target.energy END,
                       CASE WHEN value ? 'loudness' THEN EXCLUDED.loudness ELSE target.loudness END,
                       CASE WHEN value ? 'loudnessLufs' THEN EXCLUDED."loudnessLufs" ELSE target."loudnessLufs" END,
                       CASE WHEN value ? 'truePeakDb' THEN EXCLUDED."truePeakDb" ELSE target."truePeakDb" END,
                       CASE WHEN value ? 'dynamicRange' THEN EXCLUDED."dynamicRange" ELSE target."dynamicRange" END,
                       CASE WHEN value ? 'danceability' THEN EXCLUDED.danceability ELSE target.danceability END,
                       CASE WHEN value ? 'valence' THEN EXCLUDED.valence ELSE target.valence END,
                       CASE WHEN value ? 'arousal' THEN EXCLUDED.arousal ELSE target.arousal END,
                       CASE WHEN value ? 'instrumentalness' THEN EXCLUDED.instrumentalness ELSE target.instrumentalness END,
                       CASE WHEN value ? 'acousticness' THEN EXCLUDED.acousticness ELSE target.acousticness END,
                       CASE WHEN value ? 'speechiness' THEN EXCLUDED.speechiness ELSE target.speechiness END,
                       CASE WHEN value ? 'moodHappy' THEN EXCLUDED."moodHappy" ELSE target."moodHappy" END,
                       CASE WHEN value ? 'moodSad' THEN EXCLUDED."moodSad" ELSE target."moodSad" END,
                       CASE WHEN value ? 'moodRelaxed' THEN EXCLUDED."moodRelaxed" ELSE target."moodRelaxed" END,
                       CASE WHEN value ? 'moodAggressive' THEN EXCLUDED."moodAggressive" ELSE target."moodAggressive" END,
                       CASE WHEN value ? 'moodParty' THEN EXCLUDED."moodParty" ELSE target."moodParty" END,
                       CASE WHEN value ? 'moodAcoustic' THEN EXCLUDED."moodAcoustic" ELSE target."moodAcoustic" END,
                       CASE WHEN value ? 'moodElectronic' THEN EXCLUDED."moodElectronic" ELSE target."moodElectronic" END,
                       CASE WHEN value ? 'danceabilityMl' THEN EXCLUDED."danceabilityMl" ELSE target."danceabilityMl" END
                FROM input
                WHERE value->>'remoteId' = EXCLUDED."remoteId"
            ),
            "moodTags" = EXCLUDED."moodTags",
            "essentiaGenres" = EXCLUDED."essentiaGenres", "lastfmTags" = EXCLUDED."lastfmTags",
            origin = 'FEDERATED', "filePath" = NULL, "removedAt" = NULL,
            "updatedAt" = NOW()
`;

function trackPayload(
    peerId: string,
    item: TrackEnvelope,
    album: RemoteAlbumRow,
    id: string,
): object {
    const values = syncedFederationTrackValues(item, album.id);
    return {
        id,
        peerId,
        remoteId: item.id,
        ...values,
        fileModified: values.fileModified.toISOString(),
    };
}

/** Upserts one bounded track page through one parameter-bound statement. */
export async function upsertFederationTrackPage(
    transaction: FederationPageWriteClient,
    peerId: string,
    rows: readonly {
        item: TrackEnvelope;
        album: RemoteAlbumRow;
        existing: RemoteTrackRow | null;
    }[],
): Promise<RemoteTrackRow[]> {
    if (rows.length === 0) return [];
    const payload = serializedPayload(rows, ({ item, album, existing }) =>
        trackPayload(
            peerId,
            item,
            album,
            existing?.id ?? `fed:${randomUUID()}`,
        ),
    );
    const stored = await transaction.$queryRaw<unknown>`
        WITH input AS (
            SELECT raw::jsonb AS value
            FROM unnest(${payload}::text[]) AS serialized(raw)
        )
        ${TRACK_UPSERT}
        RETURNING id, "peerId", "remoteId", "audioHash"
    `;
    return confirmedRows(peerId, rows, stored, storedTrack);
}
