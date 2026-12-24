/** Compare a provider song with the library as it is now. */
import type { getSystemSettings } from "../../utils/systemSettings";
import type { SongUpgradeTarget } from "../songDownload/songUpgradeTarget";
import {
    allowsUpgrades,
    findUpgradeTarget,
} from "../songUpgrade/upgradeEligibility";
import { findLibraryPresence, type ProviderSong } from "./libraryPresence";

/** Settings snapshot of one decision. */
export type SaveSettings = Awaited<ReturnType<typeof getSystemSettings>>;

/** Download the song, perhaps as an upgrade, or leave the library as it is. */
export type LibraryDecision =
    | { outcome: "in_library" }
    | { song: ProviderSong; upgrade: SongUpgradeTarget | null };

/** Decide about a TIDAL song, which may replace one YouTube copy. */
export async function checkTidalSong(
    song: ProviderSong,
    settings: SaveSettings,
): Promise<LibraryDecision> {
    const presence = await findLibraryPresence(song);
    if (presence.kind === "absent") return { song, upgrade: null };
    const upgrade =
        settings && allowsUpgrades(settings)
            ? await findUpgradeTarget(song, presence)
            : null;
    return upgrade ? { song, upgrade } : { outcome: "in_library" };
}

/** Decide about a YouTube Music song, which never replaces anything. */
export async function checkYoutubePresence(
    song: ProviderSong,
): Promise<LibraryDecision> {
    const presence = await findLibraryPresence(song);
    return presence.kind === "absent"
        ? { song, upgrade: null }
        : { outcome: "in_library" };
}
