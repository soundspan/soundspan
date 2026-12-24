import { useEffect, useMemo, useState } from "react";
import type { CatalogPage } from "@/lib/api/catalogSearch";
import {
    ARRIVAL_WINDOW_MS,
    type CatalogArrival,
    groupArrivals,
} from "../catalogMerge";

/** Catalog results stay fresh as long as the server caches them. */
export const CATALOG_STALE_MS = 15 * 60 * 1000;
// Covers the time between an answer and the render that sees it.
const RENDER_GRACE_MS = 50;

/** A catalog page with the time that it reached the browser. */
export type StampedPage<Row> = CatalogPage<Row> & CatalogArrival<Row>;

/** Record when a page arrived, so that later pages never reorder shown rows. */
export async function stampArrival<Row>(
    page: Promise<CatalogPage<Row>>,
): Promise<StampedPage<Row>> {
    return { ...(await page), receivedAt: Date.now() };
}

/**
 * Hold back the newest group of pages until its window closes, because another
 * provider can still join it. Nothing waits once every provider has answered.
 */
export function useSettledArrivals<Row>(
    arrivals: readonly CatalogArrival<Row>[],
    isFetching: boolean,
): readonly CatalogArrival<Row>[] {
    const [closedAt, setClosedAt] = useState(0);
    const groups = useMemo(() => groupArrivals(arrivals), [arrivals]);
    const newestStart = groups.at(-1)?.startedAt ?? 0;
    const isOpen = isFetching && newestStart > closedAt;

    useEffect(() => {
        if (!isOpen) return;
        const timer = setTimeout(
            () => setClosedAt(newestStart),
            ARRIVAL_WINDOW_MS + RENDER_GRACE_MS,
        );
        return () => clearTimeout(timer);
    }, [isOpen, newestStart]);

    return useMemo(
        () =>
            isOpen
                ? groups.slice(0, -1).flatMap((group) => group.arrivals)
                : arrivals,
        [arrivals, groups, isOpen],
    );
}
