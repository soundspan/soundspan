import { skipToken, useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { isApiRecord } from "@/lib/api/responseFields";
import { useAuth } from "@/lib/auth-context";
import { queryKeys } from "@/lib/queryKeys";

const hidden = { showYtMusicExplore: false, showTidalExplore: false };

function preferences(input: unknown, userId: string) {
    if (!isApiRecord(input)) return hidden;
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

/** Cache only the current listener's Explore flags. Hide providers until those flags load. */
export function useUserSettingsExplorePrefs() {
    const { user, isAuthenticated, isLoading } = useAuth();
    const userId = !isLoading && isAuthenticated && user?.id;
    const { data } = useQuery({
        queryKey: queryKeys.userSettings(userId || undefined),
        queryFn: userId
            ? async ({ signal }) => {
                  const settings: unknown = await api.getSettings(signal);
                  signal.throwIfAborted();
                  return preferences(settings, userId);
              }
            : skipToken,
        staleTime: 5 * 60 * 1000,
    });
    return userId && data ? data : hidden;
}
