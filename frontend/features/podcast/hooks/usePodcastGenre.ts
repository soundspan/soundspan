import { useEffect, useRef } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { PodcastDiscoveryItem } from "@/lib/api/podcasts";
import { queryKeys } from "@/lib/queryKeys";

const PAGE_SIZE = 20;
// The backend slices each offset from the first 200 iTunes search results.
const MAX_RESULTS = 200;

function uniqueShows(pages: PodcastDiscoveryItem[][]) {
    const seen = new Map<string, PodcastDiscoveryItem>();
    for (const page of pages) {
        for (const show of page) {
            if (!seen.has(show.id)) seen.set(show.id, show);
        }
    }
    return Array.from(seen.values());
}

function useNextPage(
    page: number | undefined,
    fetchPage: (options: { cancelRefetch: false }) => Promise<unknown>,
) {
    const target = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const element = target.current;
        // Replace the observer on each completed page even if React batches
        // a fast request and its result into a single render.
        if (!page || !element) return;
        let active = true;
        const observer = new IntersectionObserver(
            (entries) => {
                if (active && entries[0]?.isIntersecting)
                    void fetchPage({ cancelRefetch: false });
            },
            { threshold: 0.1 },
        );
        observer.observe(element);
        return () => {
            active = false;
            observer.disconnect();
        };
    }, [page, fetchPage]);
    return target;
}

/** Own one active request per genre and keep previously loaded links on a page failure. */
export function usePodcastGenre(genreId: number) {
    const {
        data,
        hasNextPage,
        isFetching,
        isPaused,
        isError,
        isFetchNextPageError,
        fetchNextPage,
        refetch,
    } = useInfiniteQuery({
        queryKey: queryKeys.podcastGenre(genreId),
        queryFn: ({ pageParam, signal }) =>
            api.getPodcastsByGenrePaginated(
                genreId,
                PAGE_SIZE,
                pageParam,
                signal,
            ),
        initialPageParam: 0,
        getNextPageParam: (page, _pages, offset) => {
            const next = offset + PAGE_SIZE;
            return page.length === PAGE_SIZE && next < MAX_RESULTS
                ? next
                : undefined;
        },
        retry: false,
    });
    const end = useNextPage(
        hasNextPage && !isFetching && !isPaused && !isError
            ? data?.pages.length
            : undefined,
        fetchNextPage,
    );
    return {
        shows: uniqueShows(data?.pages ?? []),
        isFetching,
        isPaused,
        isError,
        hasNextPage,
        end,
        retry: isFetchNextPageError ? fetchNextPage : refetch,
    };
}
