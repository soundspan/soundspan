"use client";

import { useEffect, useState } from "react";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { queryKeys } from "@/lib/queryKeys";
import type { ChoiceKind } from "../tasteDraft";

const SEARCH_DELAY_MS = 250;

/** Follow a search field after the listener pauses typing. */
export function useSettledSearch(value: string): string {
    const [settled, setSettled] = useState(value);
    useEffect(() => {
        const timer = setTimeout(() => setSettled(value), SEARCH_DELAY_MS);
        return () => clearTimeout(timer);
    }, [value]);
    return settled.trim();
}

/** Page through the artists or genres that match a search. */
export function useListeningOptions(kind: ChoiceKind, q: string) {
    const query = useInfiniteQuery({
        queryKey: queryKeys.listeningChoices(kind, q),
        queryFn: ({ pageParam, signal }) =>
            api.getListeningOptions(kind, { q, cursor: pageParam }, signal),
        initialPageParam: undefined as string | undefined,
        getNextPageParam: (page) => page.nextCursor ?? undefined,
        placeholderData: keepPreviousData,
        staleTime: 60_000,
    });
    const options = [
        ...new Map(
            (query.data?.pages ?? [])
                .flatMap((page) => page.items)
                .map((option) => [option.value, option]),
        ).values(),
    ];
    return { ...query, options };
}
