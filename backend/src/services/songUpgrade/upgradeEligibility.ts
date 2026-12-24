/** Decide whether a TIDAL song may replace a copy downloaded from YouTube. */
import { config } from "../../config";
import type { SongUpgradeTarget } from "../songDownload/songUpgradeTarget";
import type {
    LibraryPresence,
    ProviderSong,
} from "../songSave/libraryPresence";
import { isSameRecording } from "../songSave/songMatching";
import { findYoutubeCopy } from "./youtubeCopy";

/** Settings that allow a lossless TIDAL replacement. */
export interface UpgradeSettings {
    upgradeYoutubeSongs?: boolean | null;
    tidalQuality?: string | null;
}

/** Only a lossless TIDAL connection can improve on a YouTube file. */
export function allowsUpgrades(settings: UpgradeSettings): boolean {
    return (
        settings.upgradeYoutubeSongs === true &&
        (settings.tidalQuality === "LOSSLESS" ||
            settings.tidalQuality === "HI_RES_LOSSLESS")
    );
}

/**
 * Name the one library file that the song may replace. Null in every doubtful
 * case, which keeps the library as it is.
 */
export async function findUpgradeTarget(
    song: ProviderSong,
    presence: LibraryPresence,
): Promise<SongUpgradeTarget | null> {
    if (presence.kind !== "one" || !isSameRecording(song, presence.track))
        return null;
    if (song.duration === null || song.album === null) return null;
    const { id, filePath } = presence.track;
    const recording = {
        recordingTitle: song.title,
        recordingArtist: song.artist,
        recordingAlbum: song.album,
        recordingDuration: song.duration,
    };
    // The database can lag behind the disk, so the file speaks for itself.
    const copy = await findYoutubeCopy(
        config.music.musicPath,
        filePath,
        recording,
    );
    return (
        copy && {
            replacesTrackId: id,
            replacesPath: filePath,
            replacesIdentity: copy.identity,
            ...recording,
        }
    );
}
