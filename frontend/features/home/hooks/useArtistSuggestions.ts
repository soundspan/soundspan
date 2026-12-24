/** Actions and lazy pictures of the "Recommended For You" shelf. */

import {
    useMutation,
    useQuery,
    useQueryClient,
    type QueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { SuggestedArtist } from "@/lib/api/recommendations";
import { queryKeys } from "@/lib/queryKeys";

const MISSING_PICTURE_STALE_MS = 10 * 60 * 1000;

type Shelf = { artists: SuggestedArtist[] };

const refreshShelf = (client: QueryClient) =>
    client.invalidateQueries({ queryKey: queryKeys.forYou() });

function removeFromShelf(client: QueryClient, id: string): void {
    client.setQueriesData<Shelf>({ queryKey: queryKeys.forYou() }, (shelf) =>
        shelf
            ? { artists: shelf.artists.filter((artist) => artist.id !== id) }
            : shelf,
    );
}

/** Hide a suggested artist for good. The toast offers to undo it. */
export function useHideSuggestion() {
    const client = useQueryClient();
    const undo = useMutation({
        mutationFn: (artist: SuggestedArtist) =>
            api.unhideSuggestion(artist.id),
        networkMode: "always",
        onError: (_error, artist) =>
            toast.error(`Could not bring back ${artist.name}`),
        onSettled: () => refreshShelf(client),
    });
    return useMutation({
        mutationFn: (artist: SuggestedArtist) => api.hideSuggestion(artist.id),
        networkMode: "always",
        onSuccess: (_result, artist) => {
            removeFromShelf(client, artist.id);
            toast.success(`${artist.name} will not be suggested again`, {
                action: { label: "Undo", onClick: () => undo.mutate(artist) },
            });
        },
        onError: (_error, artist) =>
            toast.error(`Could not hide ${artist.name}`),
        onSettled: () => refreshShelf(client),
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
