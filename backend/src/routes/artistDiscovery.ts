/** The parts of the page of an artist that the library does not have. */
import { lastFmService } from "../services/lastfm";
import { resolveAlbumCover } from "../services/metadata/albumCoverResolver";
import { resolveArtistImage } from "../services/metadata/artistImageResolver";
import {
    findFreshCatalogReleaseGroups,
    logCatalogPersistenceError,
    persistCatalogReleaseGroups,
} from "../services/metadata/catalogPersistence";
import { musicBrainzService } from "../services/musicbrainz";
import { findArtistSummary } from "../services/musicData/artistSummary";
import { findArtistGenres } from "../services/musicData/genres";
import { getSimilarArtists } from "../services/musicData/similarArtists";
import { withinPageTime } from "../services/musicData/sources";
import { logger } from "../utils/logger";
import { normalizeToArray } from "../utils/normalize";

/** Albums whose cover is looked up. The others link to the Cover Art Archive. */
const MAX_COVER_LOOKUPS = 10;
const SIMILAR_ARTISTS = 10;
const GENRES = 5;
const PRIMARY_TYPES: ReadonlySet<string> = new Set(["Album", "EP"]);
const EXCLUDED_TYPES: ReadonlySet<string> = new Set([
    "Live",
    "Compilation",
    "Soundtrack",
    "Remix",
    "DJ-mix",
    "Mixtape/Street",
]);

function isStudioRelease(rg: any): boolean {
    const secondaryTypes: string[] = rg["secondary-types"] || [];
    return (
        PRIMARY_TYPES.has(rg["primary-type"]) &&
        !secondaryTypes.some((type) => EXCLUDED_TYPES.has(type))
    );
}

async function readReleaseGroups(mbid: string): Promise<any[]> {
    const catalog = await findFreshCatalogReleaseGroups(mbid);
    if (catalog !== null) return catalog;
    const releaseGroups = await musicBrainzService.getReleaseGroups(
        mbid,
        ["album", "ep"],
        100,
        { strict: true },
    );
    void persistCatalogReleaseGroups({
        artistMbid: mbid,
        releaseGroups,
    }).catch(logCatalogPersistenceError);
    return releaseGroups;
}

async function findCover(artistName: string, rg: any, index: number) {
    const archiveUrl = `https://coverartarchive.org/release-group/${rg.id}/front-500`;
    if (index >= MAX_COVER_LOOKUPS) return archiveUrl;
    try {
        const resolution = await resolveAlbumCover({
            artistName,
            albumTitle: rg.title,
            rgMbid: rg.id,
        });
        return resolution?.url ?? archiveUrl;
    } catch {
        return archiveUrl;
    }
}

async function describeAlbum(artistName: string, rg: any, index: number) {
    const releaseDate: string | null = rg["first-release-date"] || null;
    return {
        id: rg.id, // MBID - used for linking
        rgMbid: rg.id, // Release group MBID - used for downloads
        mbid: rg.id, // Fallback MBID
        title: rg.title,
        type: rg["primary-type"],
        year: releaseDate ? parseInt(releaseDate.substring(0, 4)) : null,
        releaseDate,
        coverUrl: await findCover(artistName, rg, index),
        owned: false, // Discovery albums are never owned
    };
}

/** Studio albums and EPs, newest first. Null when the lookup fails. */
export async function loadDiscoveryAlbums(artistName: string, mbid: string) {
    try {
        const releaseGroups = await readReleaseGroups(mbid);
        const albums = await Promise.all(
            releaseGroups
                .filter(isStudioRelease)
                .map((rg, index) => describeAlbum(artistName, rg, index)),
        );
        // Albums without a year go last.
        return albums.sort((a, b) => (b.year || 0) - (a.year || 0));
    } catch (error) {
        logger.error(`Failed to get discography for ${artistName}:`, error);
        return null;
    }
}

type LastFmArtist = Awaited<ReturnType<typeof lastFmService.getArtistInfo>>;

/** Similar artists with pictures. Other services help out without Last.fm. */
export async function loadDiscoverySimilarArtists(
    artistName: string,
    mbid: string | null,
    lastFmInfo: LastFmArtist,
) {
    // Last.fm sends a single artist as an object
    const known: any[] = normalizeToArray(lastFmInfo?.similar?.artist);
    const similar: { name: string; mbid?: string; url: string }[] =
        known.length > 0
            ? known
            : await withinPageTime(() =>
                  getSimilarArtists(mbid || "", artistName, SIMILAR_ARTISTS),
              );
    return Promise.all(
        similar.slice(0, SIMILAR_ARTISTS).map(async (artist) => {
            const image = await resolveArtistImage({
                artistName: artist.name,
                mbid: artist.mbid || null,
            });
            return {
                id: artist.mbid || artist.name,
                name: artist.name,
                mbid: artist.mbid || null,
                url: artist.url,
                image: image?.url ?? null,
            };
        }),
    );
}

/** Last.fm lists several artists with one name under a text like this. */
function isDisambiguation(text: string): boolean {
    const bio = text.toLowerCase();
    return (
        (bio.includes("there are") &&
            (bio.includes("artist") || bio.includes("band")) &&
            bio.includes("with the name")) ||
        bio.includes("there is more than one artist") ||
        bio.includes("multiple artists")
    );
}

/** Text about the artist from Last.fm, or else from Wikipedia. */
export async function loadDiscoverySummary(
    artistName: string,
    mbid: string | null,
    lastFmInfo: LastFmArtist,
): Promise<string | null> {
    const bio: string | undefined = lastFmInfo?.bio?.summary;
    if (bio && !isDisambiguation(bio)) return bio;
    const [summary] = await withinPageTime(async () => {
        const text = await findArtistSummary(artistName, mbid);
        return text ? [text] : [];
    });
    return summary ?? null;
}

/** Genres from Last.fm, or else from the services that need no key. */
export async function loadDiscoveryGenres(
    artistName: string,
    mbid: string | null,
    lastFmInfo: LastFmArtist,
): Promise<string[]> {
    // Last.fm sends a single tag as an object
    const tags = normalizeToArray(lastFmInfo?.tags?.tag)
        .map((tag: any) => tag?.name)
        .filter(Boolean);
    if (tags.length > 0) return tags;
    const genres = await withinPageTime(() =>
        findArtistGenres(artistName, mbid),
    );
    return genres.slice(0, GENRES);
}
