/** Actions and lazy pictures of the "Recommended For You" shelf. */

import { useQuery, type QueryClient } from "@tanstack/react-query";
import { useHideWithUndo } from "@/hooks/useHideWithUndo";
import { api } from "@/lib/api";
import type { SuggestedArtist } from "@/lib/api/recommendations";
import { queryKeys } from "@/lib/queryKeys";

const MISSING_PICTURE_STALE_MS = 10 * 60 * 1000;

type Shelf = { artists: SuggestedArtist[] };

function removeFromShelf(client: QueryClient, id: string): void {
    client.setQueriesData<Shelf>({ queryKey: queryKeys.forYou() }, (shelf) =>
        shelf
            ? { artists: shelf.artists.filter((artist) => artist.id !== id) }
            : shelf,
    );
}

/** Hide a suggested artist for good. The toast offers to undo it. */
export function useHideSuggestion() {
    return useHideWithUndo<SuggestedArtist>({
        hide: ({ id }) => api.hideSuggestion(id),
        unhide: ({ id }) => api.unhideSuggestion(id),
        nameOf: ({ name }) => name,
        // Trending Now leaves out hidden artists too.
        listKeys: [queryKeys.forYou(), queryKeys.trendingSongs()],
        remove: (client, { id }) => removeFromShelf(client, id),
    });
}

/** Look up a picture that the server has not looked for yet. */
export function useSuggestionImage(
    artist: SuggestedArtist,
    enabled: boolean,
): string | null {
    const { data } = useQuery({
        queryKey: queryKeys.suggestionImage(artist.id),
        queryFn: ({ signal }) => api.getSuggestionImage(artist.id, signal),
        enabled: enabled && artist.coverPending,
        // The server may have missed a picture because a provider was down.
        staleTime: ({ state }) =>
            state.data?.coverArt ? Infinity : MISSING_PICTURE_STALE_MS,
        retry: false,
    });
    return artist.coverArt ?? data?.coverArt ?? null;
}
