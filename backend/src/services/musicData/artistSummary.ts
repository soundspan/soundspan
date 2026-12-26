import { isRealArtistMbid } from "../../utils/musicIds";
import { wikidataService } from "../wikidata";

/** Wikipedia text about an artist, or null. It needs a MusicBrainz id. */
export async function findArtistSummary(
    name: string,
    mbid: string | null,
): Promise<string | null> {
    if (!mbid || !isRealArtistMbid(mbid)) return null;
    const { summary } = await wikidataService.getArtistInfo(name, mbid);
    return summary || null;
}
