import type { Prisma } from "@prisma/client";
import { normalizeArtistName } from "../utils/artistNormalization";
import { prisma } from "../utils/db";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import { withNumericFileSize } from "../utils/recordingBytes";
import { lastFmService } from "./lastfm";
import {
    matchTrackSuggestions,
    parseTrackSuggestions,
    TRACK_RECOMMENDATION_LIMIT,
    type TrackSuggestion,
} from "./trackRecommendationMatches";

type SeedInput = { seedTrackId?: string; artist?: string; title?: string };

async function resolveSeed(input: SeedInput) {
    const track = input.seedTrackId
        ? await prisma.track.findUnique({
              where: {
                  id: input.seedTrackId,
                  ...TRACK_VISIBLE_WHERE,
                  AND: [TRACK_BROWSE_WHERE],
              },
              select: {
                  id: true,
                  title: true,
                  album: {
                      select: {
                          title: true,
                          artist: { select: { id: true, name: true } },
                      },
                  },
              },
          })
        : null;
    const artist = track?.album.artist.name || input.artist?.trim();
    const title = track?.title || input.title?.trim();
    if (!artist || !title) return null;
    return {
        seedTrack: {
            id: track?.id || null,
            title,
            artist,
            album: track?.album.title || null,
        },
        artistId: track?.album.artist.id,
    };
}

function loadCandidates(filter: Prisma.TrackWhereInput, take: number) {
    return prisma.track.findMany({
        where: {
            ...TRACK_VISIBLE_WHERE,
            AND: [TRACK_BROWSE_WHERE, filter],
        },
        include: { album: { include: { artist: true } } },
        take,
    });
}

async function sameArtistRecommendations(
    seed: NonNullable<Awaited<ReturnType<typeof resolveSeed>>>,
) {
    const { id, artist } = seed.seedTrack;
    const filter: Prisma.TrackWhereInput = id
        ? {
              id: { not: id },
              album: { artistId: seed.artistId },
          }
        : {
              album: {
                  artist: {
                      OR: [
                          { name: { equals: artist, mode: "insensitive" } },
                          { normalizedName: normalizeArtistName(artist) },
                      ],
                  },
              },
          };
    const tracks = await loadCandidates(filter, TRACK_RECOMMENDATION_LIMIT);
    return tracks.map((track) => ({
        ...withNumericFileSize(track),
        inLibrary: true,
        similarity: 0,
        matchConfidence: 100,
        recommendationSource: "same-artist-fallback",
    }));
}

function matchingArtists(
    suggestions: readonly TrackSuggestion[],
): Prisma.ArtistWhereInput[] {
    const normalized = new Set(
        suggestions.map((s) => s.normalizedArtist).filter(Boolean),
    );
    const names = new Set(
        suggestions.map((s) => s.primaryArtist).filter(Boolean),
    );
    const clauses: Prisma.ArtistWhereInput[] = [];
    if (normalized.size)
        clauses.push({ normalizedName: { in: [...normalized] } });
    for (const name of names)
        clauses.push({ name: { equals: name, mode: "insensitive" } });
    return clauses;
}

async function providerRecommendations(
    suggestions: readonly TrackSuggestion[],
) {
    const artists = matchingArtists(suggestions);
    const candidates = artists.length
        ? await loadCandidates({ album: { artist: { OR: artists } } }, 4000)
        : [];
    if (candidates.length > 0)
        return matchTrackSuggestions(suggestions, candidates);
    const titles = suggestions.map((s) => s.title);
    const fallback = await loadCandidates(
        { title: { in: titles, mode: "insensitive" } },
        500,
    );
    return matchTrackSuggestions(suggestions, fallback);
}

/** Resolve a visible seed and match provider suggestions or fall back to its artist. */
export async function loadTrackRecommendations(input: SeedInput) {
    const seed = await resolveSeed(input);
    if (!seed) return null;
    const { seedTrack } = seed;
    const reply: unknown = await lastFmService.getSimilarTracks(
        seedTrack.artist,
        seedTrack.title,
        TRACK_RECOMMENDATION_LIMIT,
    );
    const suggestions = parseTrackSuggestions(reply);
    const recommendations = suggestions.length
        ? await providerRecommendations(suggestions)
        : await sameArtistRecommendations(seed);
    return { seedTrack, recommendations };
}
