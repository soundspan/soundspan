/** Debug output that shows why a vibe queue has its songs and order. */
import { prisma } from "../utils/db";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import { logger } from "../utils/logger";
import type { RadioTrackRow } from "./libraryRadioStationSelection";

const MAX_LOGGED_TRACKS = 50;
const WIDE_LINE = "=".repeat(100);
const THIN_LINE = "-".repeat(100);
const TABLE_HEADER = [
    "#".padEnd(3),
    "TRACK".padEnd(35),
    "ARTIST".padEnd(20),
    "BPM".padEnd(6),
    "ENG".padEnd(5),
    "VAL".padEnd(5),
    "H".padEnd(4),
    "S".padEnd(4),
    "R".padEnd(4),
    "A".padEnd(4),
    "MODE   ",
    "GENRES",
].join(" | ");

function loadLoggedSource(trackId: string) {
    return prisma.track.findUnique({
        where: {
            id: trackId,
            ...TRACK_VISIBLE_WHERE,
            AND: [TRACK_BROWSE_WHERE],
        },
        include: {
            album: { include: { artist: { select: { name: true } } } },
            trackGenres: { include: { genre: { select: { name: true } } } },
        },
    });
}

type LoggedSource = NonNullable<Awaited<ReturnType<typeof loadLoggedSource>>>;

const formatNumber = (value: number | null, digits = 2): string =>
    value?.toFixed(digits) || "N/A";

const formatList = (values: string[] | null | undefined): string =>
    (values || []).join(", ") || "N/A";

function logSource(source: LoggedSource): void {
    logger.debug(`SOURCE: "${source.title}" by ${source.album.artist.name}`);
    logger.debug(`  Album: ${source.album.title}`);
    logger.debug(`  Analysis Mode: ${source.analysisMode || "unknown"}`);
    logger.debug(
        `  BPM: ${formatNumber(source.bpm, 1)} | Energy: ${formatNumber(source.energy)} | Valence: ${formatNumber(source.valence)}`,
    );
    logger.debug(
        `  Danceability: ${formatNumber(source.danceability)} | Arousal: ${formatNumber(source.arousal)} | Key: ${source.keyScale || "N/A"}`,
    );
    logger.debug(
        `  ML Moods: Happy=${formatNumber(source.moodHappy)}, Sad=${formatNumber(source.moodSad)}, Relaxed=${formatNumber(source.moodRelaxed)}, Aggressive=${formatNumber(source.moodAggressive)}`,
    );
    logger.debug(
        `  Genres: ${formatList(source.trackGenres.map((tg) => tg.genre.name))}`,
    );
    logger.debug(`  Last.fm Tags: ${formatList(source.lastfmTags)}`);
    logger.debug(`  Mood Tags: ${formatList(source.moodTags)}`);
}

function formatRow(track: RadioTrackRow, index: number): string {
    const genres = track.trackGenres.slice(0, 3).map((tg) => tg.genre.name);
    return [
        String(index + 1).padEnd(3),
        track.title.substring(0, 33).padEnd(35),
        track.album.artist.name.substring(0, 18).padEnd(20),
        (track.bpm ? track.bpm.toFixed(0) : "N/A").padEnd(6),
        formatNumber(track.energy).padEnd(5),
        formatNumber(track.valence).padEnd(5),
        formatNumber(track.moodHappy).padEnd(4),
        formatNumber(track.moodSad).padEnd(4),
        formatNumber(track.moodRelaxed).padEnd(4),
        formatNumber(track.moodAggressive).padEnd(4),
        (track.analysisMode || "std").substring(0, 7).padEnd(8),
        genres.join(", "),
    ].join(" | ");
}

function logQueue(tracks: RadioTrackRow[]): void {
    logger.debug("\n" + THIN_LINE);
    logger.debug(
        `VIBE QUEUE - ${tracks.length} tracks (showing up to ${MAX_LOGGED_TRACKS}, SORTED BY MATCH SCORE)`,
    );
    logger.debug(THIN_LINE);
    logger.debug(TABLE_HEADER);
    logger.debug(THIN_LINE);
    tracks
        .slice(0, MAX_LOGGED_TRACKS)
        .forEach((track, index) => logger.debug(formatRow(track, index)));
    if (tracks.length > MAX_LOGGED_TRACKS) {
        logger.debug(
            `... and ${tracks.length - MAX_LOGGED_TRACKS} more tracks`,
        );
    }
}

/** Log the features of the source song and a table of the finished queue. */
export async function logVibeQueue(
    sourceTrackId: string,
    tracks: RadioTrackRow[],
): Promise<void> {
    logger.debug("\n" + WIDE_LINE);
    logger.debug("VIBE QUEUE ANALYSIS - Source Track");
    logger.debug(WIDE_LINE);
    const source = await loadLoggedSource(sourceTrackId);
    if (source) logSource(source);
    logQueue(tracks);
    logger.debug(WIDE_LINE + "\n");
}
