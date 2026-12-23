import type { AlbumLocation } from "@prisma/client";
import { prisma } from "../src/utils/db";

/** One artist with one album and a run of tracks for the taste suites. */
export interface TasteArtistSeed {
    id: string;
    tracks?: number;
    name?: string;
    mbid?: string;
    displayName?: string;
    genres?: string[];
    userGenres?: string[];
    lastfmTags?: string[];
    essentiaGenres?: string[];
    location?: AlbumLocation;
    /** Peer that owns the tracks. Local when omitted. */
    peerId?: string;
    removed?: boolean;
    /** Position in the neutral sample. Higher values are sampled later. */
    random?: number;
}

function trackRows(seed: TasteArtistSeed) {
    const { id, peerId } = seed;
    return Array.from({ length: seed.tracks ?? 1 }, (_, index) => ({
        id: `${id}-${index}`,
        albumId: id,
        title: `${id} ${index}`,
        trackNo: index + 1,
        duration: 180,
        fileModified: new Date(0),
        fileSize: 1_000,
        lastfmTags: seed.lastfmTags ?? [],
        essentiaGenres: seed.essentiaGenres ?? [],
        removedAt: seed.removed ? new Date(0) : null,
        random: seed.random ?? 0.1,
        ...(peerId
            ? {
                  origin: "FEDERATED" as const,
                  peerId,
                  remoteId: `${id}-${index}`,
              }
            : {}),
    }));
}

/** Insert an artist, its album and its tracks. */
export async function seedTasteArtist(seed: TasteArtistSeed): Promise<void> {
    const name = seed.name ?? seed.id;
    await prisma.artist.create({
        data: {
            id: seed.id,
            mbid: seed.mbid ?? `mbid-${seed.id}`,
            name,
            normalizedName: name.toLowerCase(),
            displayName: seed.displayName,
            genres: seed.genres,
            userGenres: seed.userGenres,
        },
    });
    await prisma.album.create({
        data: {
            id: seed.id,
            rgMbid: `rg-${seed.id}`,
            artistId: seed.id,
            title: seed.id,
            primaryType: "Album",
            location: seed.location ?? "LIBRARY",
        },
    });
    await prisma.track.createMany({ data: trackRows(seed) });
}

/** Remove everything the taste suites create, users included. */
export async function clearTasteLibrary(): Promise<void> {
    // Deleting a linked song empties its side of the mapping, and two emptied
    // mappings collide in the unique index. Delete the mappings first.
    await prisma.trackMapping.deleteMany();
    await prisma.artist.deleteMany();
    await prisma.trackTidal.deleteMany();
    await prisma.trackYtMusic.deleteMany();
    await prisma.federationPeer.deleteMany();
    await prisma.dislikedEntity.deleteMany();
    await prisma.user.deleteMany();
}
