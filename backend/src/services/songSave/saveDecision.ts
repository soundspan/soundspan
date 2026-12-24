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
import type { SongUpgradeTarget } from "../songDownload/songUpgradeTarget";
import {
    allowsUpgrades,
    findUpgradeTarget,
} from "../songUpgrade/upgradeEligibility";
import { youtubeDownloadService } from "../youtubeDownload";
import { type FinishedPlay, loadFinishedPlay } from "./finishedPlay";
import { findLibraryPresence, type ProviderSong } from "./libraryPresence";
import {
    countRecentSaves,
    findSaveOwner,
    isAlbumDeclined,
    loadPriorSaves,
} from "./saveFacts";
import { canSavePlays, priorSaveOutcome } from "./savePolicy";
import { createSongSave } from "./saveRequest";

type Settings = Awaited<ReturnType<typeof getSystemSettings>>;
type PlayedTrack = NonNullable<FinishedPlay["track"]>;
type Candidate =
    | { outcome: SongSaveOutcome }
    | { song: ProviderSong; upgrade: SongUpgradeTarget | null };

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
    const prior = priorSaveOutcome(await loadPriorSaves(songKey(target)), now);
    if (prior) return prior;
    if (await isAlbumDeclined(rgMbids, now)) return "declined";
    const recent = await countRecentSaves(userId, now);
    return recent >= config.requests.dailyCapFromPlays ? "daily_cap" : null;
}

async function checkTidalSong(
    song: ProviderSong,
    settings: Settings,
): Promise<Candidate> {
    const presence = await findLibraryPresence(song);
    if (presence.kind === "absent") return { song, upgrade: null };
    const upgrade =
        settings && allowsUpgrades(settings)
            ? await findUpgradeTarget(song, presence)
            : null;
    return upgrade ? { song, upgrade } : { outcome: "in_library" };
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
    if ((await findLibraryPresence(played)).kind !== "absent")
        return { outcome: "in_library" };
    const song = await lookUpCatalogSong(videoId, played);
    if (!song) return { outcome: "not_a_song" };
    const renamed =
        song.title !== played.title ||
        song.artist !== played.artist ||
        song.album !== played.album;
    if (renamed && (await findLibraryPresence(song)).kind !== "absent")
        return { outcome: "in_library" };
    return { song, upgrade: null };
}

async function storeSave(
    userId: string,
    target: PlayedTrack["target"],
    { song, upgrade }: Extract<Candidate, { song: ProviderSong }>,
    settings: Settings,
): Promise<SongSaveOutcome> {
    const ownerId = await findSaveOwner(settings?.savePlaysAdminId);
    if (!ownerId) return "no_admin";
    const jobId = await createSongSave({
        listenerId: userId,
        ownerId,
        target,
        song,
        upgrade,
    });
    if (!jobId) return "already_saving";
    enqueueSongDownloadInBackground(jobId);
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
