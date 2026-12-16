import { skipToken, useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { explorePreferences } from "@/lib/explorePreferences";
import { useAuth } from "@/lib/auth-context";
import { queryKeys } from "@/lib/queryKeys";

const hidden = explorePreferences(null, "");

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
                  return explorePreferences(settings, userId);
              }
            : skipToken,
        staleTime: 5 * 60 * 1000,
    });
    return userId && data ? data : hidden;
}
