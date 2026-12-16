import type { Prisma } from "@prisma/client";
import { MAX_PAGE_ITEMS } from "../../services/federationClient";
import {
    uniquePageValues,
    type TrackEnvelope,
    type RemoteAlbumRow,
    type RebindTrackRow,
} from "./federationSyncPage";

type Reader = Pick<Prisma.TransactionClient, "track">;
type MissingTrack = { item: TrackEnvelope; albumId: string };
type DiscFilter = {
    albumId: string;
    discNo: number;
    trackNo: { in: number[] };
};

function positionFilters(missing: readonly MissingTrack[]): DiscFilter[] {
    const discs = new Map<string, DiscFilter>();
    for (const { item, albumId } of missing) {
        const { discNo, trackNo } = item.attributes;
        const key = JSON.stringify([albumId, discNo]);
        const group = discs.get(key) ?? {
            albumId,
            discNo,
            trackNo: { in: [] },
        };
        group.trackNo.in.push(trackNo);
        discs.set(key, group);
    }
    return [...discs.values()];
}

function rebindFilters(
    missing: readonly MissingTrack[],
): Prisma.TrackWhereInput[] {
    const filters: Prisma.TrackWhereInput[] = [];
    for (const key of ["audioHash", "recordingMbid", "isrc"] as const) {
        const values = uniquePageValues(
            missing.map(({ item }) => item.attributes[key]),
        );
        if (values.length) filters.push({ [key]: { in: values } });
    }
    return [...filters, ...positionFilters(missing)];
}

function loadCandidates(
    transaction: Reader,
    peerId: string,
    missing: readonly MissingTrack[],
    cursor?: string,
) {
    return transaction.track.findMany({
        where: {
            peerId,
            origin: "FEDERATED",
            removedAt: null,
            ...(cursor ? { id: { gt: cursor } } : {}),
            OR: rebindFilters(missing),
        },
        orderBy: { id: "asc" },
        take: MAX_PAGE_ITEMS,
        select: {
            id: true,
            audioHash: true,
            recordingMbid: true,
            isrc: true,
            albumId: true,
            discNo: true,
            trackNo: true,
        },
    });
}

function matchesRebindCandidate(
    row: RebindTrackRow,
    item: TrackEnvelope,
    albumId: string,
): boolean {
    const attributes = item.attributes;
    return (
        (Boolean(attributes.audioHash) &&
            row.audioHash === attributes.audioHash) ||
        (Boolean(attributes.recordingMbid) &&
            row.recordingMbid === attributes.recordingMbid) ||
        (Boolean(attributes.isrc) && row.isrc === attributes.isrc) ||
        (row.albumId === albumId &&
            row.discNo === attributes.discNo &&
            row.trackNo === attributes.trackNo)
    );
}

function collectFirstMatches(
    pending: readonly MissingTrack[],
    rows: readonly RebindTrackRow[],
    found: Map<string, RebindTrackRow>,
): MissingTrack[] {
    const remaining: MissingTrack[] = [];
    for (const entry of pending) {
        const prior = rows.find((row) =>
            matchesRebindCandidate(row, entry.item, entry.albumId),
        );
        if (prior) found.set(entry.item.id, prior);
        else remaining.push(entry);
    }
    return remaining;
}

/** Match a peer's renamed tracks in ascending stored id order with at most one result page per missing key. */
export async function findRebindTracks(
    transaction: Reader,
    peerId: string,
    items: readonly TrackEnvelope[],
    albums: ReadonlyMap<string, RemoteAlbumRow>,
): Promise<Map<string, RebindTrackRow>> {
    if (items.length > MAX_PAGE_ITEMS)
        throw new RangeError("Federation page exceeded the item bound");
    let pending = items.flatMap((item) => {
        const album = albums.get(item.id);
        return album ? [{ item, albumId: album.id }] : [];
    });
    const found = new Map<string, RebindTrackRow>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGE_ITEMS; page += 1) {
        if (!pending.length) return found;
        const rows = await loadCandidates(transaction, peerId, pending, cursor);
        const remaining = collectFirstMatches(pending, rows, found);
        if (!remaining.length || rows.length < MAX_PAGE_ITEMS) return found;
        // Every full page must satisfy a remaining identity. Drop it before the next query.
        if (remaining.length === pending.length)
            throw new Error("Federation identity lookup made no progress");
        cursor = rows[rows.length - 1].id;
        pending = remaining;
    }
    throw new Error("Federation identity lookup exceeded the page bound");
}
