/** Stores genres in the way that soundspan does, for the genre suites. */
import { lastFmService } from "../src/services/lastfm";
import { applyArtistEnrichmentFields } from "../src/services/metadata/artistEnrichmentFields";
import { applyMetadataOverrides } from "../src/services/metadataOverrideActions";
import { prisma } from "../src/utils/db";
import { enrichTrackMoodTags } from "../src/workers/trackMoodTags";

/** Stores genres as the metadata services return them. */
export async function storeArtistGenres(
    id: string,
    genres: string[] | undefined,
): Promise<void> {
    await applyArtistEnrichmentFields(id, { confidence: 1, genres });
}

/** Stores genres as an administrator edits them. */
export async function editArtistGenres(
    id: string,
    genres: string[],
): Promise<void> {
    await applyMetadataOverrides(
        { type: "artist", id },
        { genres },
        { genres: { target: "userGenres" } },
    );
}

/**
 * Stores the tags of one song the way the enrichment worker does. The worker
 * keeps only tags that describe a mood.
 */
export async function tagSong(id: string, tags: string[]): Promise<void> {
    jest.spyOn(lastFmService, "getTrackInfo").mockResolvedValueOnce({
        toptags: { tag: tags.map((name) => ({ name })) },
    });
    const track = await prisma.track.findUniqueOrThrow({
        where: { id },
        include: {
            album: { include: { artist: { select: { name: true } } } },
        },
    });
    await enrichTrackMoodTags(track);
}
