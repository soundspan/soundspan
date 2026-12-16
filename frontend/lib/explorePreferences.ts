import { isApiRecord } from "./api/responseFields";

/** Keep only Explore preferences for the current listener, including on a confirmed save. */
export function explorePreferences(input: unknown, userId: string) {
    const hidden = { showYtMusicExplore: false, showTidalExplore: false };
    if (!userId || !isApiRecord(input)) return hidden;
    if (input.userId !== undefined && input.userId !== userId) return hidden;
    const { showYtMusicExplore, showTidalExplore } = input;
    // Missing settings use the database defaults. Malformed fields cannot enable a provider.
    return {
        showYtMusicExplore:
            showYtMusicExplore === undefined || showYtMusicExplore === true,
        showTidalExplore:
            showTidalExplore === undefined || showTidalExplore === true,
    };
}
