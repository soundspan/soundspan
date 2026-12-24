/** Decide what happens to one finished provider play, and store the result. */
import { config } from "../../config";
import type {
    SongSaveOutcome,
    SongSaveProvider,
} from "../../metrics/songSaveMetrics";
import { getSystemSettings } from "../../utils/systemSettings";
import { enqueueSongDownloadInBackground } from "../songDownload/songDownloadQueueService";
import { songKey } from "../songDownload/songKey";
import { knownName } from "../songDownload/songNames";
import { youtubeDownloadService } from "../youtubeDownload";
import { type FinishedPlay, loadFinishedPlay } from "./finishedPlay";
import {
    checkTidalSong,
    checkYoutubePresence,
    type LibraryDecision,
    type SaveSettings,
} from "./libraryDecision";
import type { ProviderSong } from "./libraryPresence";
import {
    countRecentSaves,
    findSaveOwner,
    isAlbumDeclined,
    loadPriorSaves,
} from "./saveFacts";
import { canSavePlays, priorSaveOutcome } from "./savePolicy";
import { createSongSave } from "./saveRequest";

type PlayedTrack = NonNullable<FinishedPlay["track"]>;
type Candidate = LibraryDecision | { outcome: "not_a_song" };

/** Result of one decision, for metrics. */
export interface SongSaveResult {
    provider: SongSaveProvider;
    outcome: SongSaveOutcome;
}

async function findRefusal(
    userId: string,
    { target, rgMbids }: PlayedTrack,
    now: Date,
): Promise<SongSaveOutcome | null> {
    const cooldownsEnabled = config.requests.deniedCooldownDays > 0;
    const prior = priorSaveOutcome(
        await loadPriorSaves(songKey(target)),
        now,
        cooldownsEnabled,
    );
    if (prior) return prior;
    if (cooldownsEnabled && (await isAlbumDeclined(rgMbids, now)))
        return "declined";
    const recent = await countRecentSaves(userId, now);
    return recent >= config.requests.dailyCapFromPlays ? "daily_cap" : null;
}

async function lookUpCatalogSong(
    videoId: string,
    played: ProviderSong,
): Promise<ProviderSong | null> {
    const found = await youtubeDownloadService.getSong(videoId);
    const title = knownName(found?.title);
    const artist = knownName(found?.artists.join(", "));
    if (!found || !title || !artist) return null;
    return {
        ...played,
        title,
        artist,
        album: found.albumTitle,
        duration: found.duration ?? played.duration,
    };
}

async function checkYoutubeSong(
    videoId: string,
    played: ProviderSong,
): Promise<Candidate> {
    const presence = await checkYoutubePresence(played);
    if ("outcome" in presence) return presence;
    const song = await lookUpCatalogSong(videoId, played);
    // The catalog can correct the names and the length, so always look again.
    return song ? checkYoutubePresence(song) : { outcome: "not_a_song" };
}

async function storeSave(
    userId: string,
    target: PlayedTrack["target"],
    { song, upgrade }: Extract<Candidate, { song: ProviderSong }>,
    settings: SaveSettings,
): Promise<SongSaveOutcome> {
    const ownerId = await findSaveOwner(settings?.savePlaysAdminId);
    if (!ownerId) return "no_admin";
    const save = await createSongSave({
        listenerId: userId,
        ownerId,
        target,
        song,
        upgrade,
    });
    if ("refusal" in save) return save.refusal;
    enqueueSongDownloadInBackground(save.jobId);
    return upgrade ? "upgrade" : "saved";
}

async function decide(play: FinishedPlay): Promise<SongSaveOutcome> {
    const { userId, provider, track } = play;
    const settings = await getSystemSettings(true);
    if (!config.features.requests || !canSavePlays(provider, settings))
        return "disabled";
    if (!track) return "no_metadata";
    const refusal = await findRefusal(userId, track, new Date());
    if (refusal) return refusal;
    const { target, song } = track;
    const candidate =
        target.provider === "tidal"
            ? await checkTidalSong(song, settings)
            : await checkYoutubeSong(target.videoId, song);
    return "outcome" in candidate
        ? candidate.outcome
        : storeSave(userId, target, candidate, settings);
}

/**
 * Decide about one finished play and queue its download when the song should
 * be saved. Null when the play is gone or is not a provider play.
 */
export async function saveFinishedPlay(
    playId: string,
): Promise<SongSaveResult | null> {
    const play = await loadFinishedPlay(playId);
    return play && { provider: play.provider, outcome: await decide(play) };
}
