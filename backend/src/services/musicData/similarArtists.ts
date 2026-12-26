/** Similar artists of any artist, from the best service that knows them. */
import { logger } from "../../utils/logger";
import { deezerService } from "../deezer";
import { lastFmService } from "../lastfm";
import { findDeezerArtist, parseDeezerArtists } from "./deezerArtists";
import { askSources, cached } from "./sources";

const CACHE_SECONDS = 7 * 24 * 60 * 60;
/** Deezer lists 20 artists at most. */
const DEEZER_ROWS = 50;
/** Similarity given to the last artist of a Deezer list. The first gets 1. */
const LOWEST_MATCH = 0.3;

/** One artist that is similar to another. */
export interface SimilarArtist {
    name: string;
    /** Only Last.fm sends MusicBrainz ids. */
    mbid?: string;
    /** Similarity from 0 to 1. */
    match: number;
    url: string;
}

/** Deezer sorts by similarity and sends no score, so the position sets it. */
function matchAt(index: number, count: number): number {
    const step = (1 - LOWEST_MATCH) / Math.max(1, count - 1);
    return Number((1 - index * step).toFixed(3));
}

async function loadDeezerSimilar(name: string): Promise<SimilarArtist[]> {
    const artist = await findDeezerArtist(name);
    if (!artist) return [];
    return cached(`deezer:similar:${artist.id}`, CACHE_SECONDS, async () => {
        const rows = await deezerService.readList(
            ["artist", artist.id, "related"],
            { limit: DEEZER_ROWS },
        );
        return parseDeezerArtists(rows).map((similar, index, all) => ({
            name: similar.name,
            match: matchAt(index, all.length),
            url: `https://www.deezer.com/artist/${similar.id}`,
        }));
    });
}

/**
 * Look up similar artists, most similar first. Pass an empty id when the
 * MusicBrainz id is unknown. Throws when the lookup failed.
 */
export async function lookUpSimilarArtists(
    mbid: string,
    name: string,
    limit = 30,
): Promise<SimilarArtist[]> {
    const similar = await askSources<SimilarArtist>([
        {
            name: "lastfm",
            load: () => lastFmService.lookUpSimilarArtists(mbid, name, limit),
        },
        { name: "deezer", load: () => loadDeezerSimilar(name) },
    ]);
    return similar.slice(0, limit);
}

/** Like {@link lookUpSimilarArtists}, but a failed lookup finds nobody. */
export async function getSimilarArtists(
    mbid: string,
    name: string,
    limit = 30,
): Promise<SimilarArtist[]> {
    try {
        return await lookUpSimilarArtists(mbid, name, limit);
    } catch (error) {
        logger.debug("Similar artist lookup failed", { error });
        return [];
    }
}
