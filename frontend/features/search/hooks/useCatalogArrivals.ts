import { useEffect, useMemo, useState } from "react";
import type { CatalogPage } from "@/lib/api/catalogSearch";
import {
    ARRIVAL_WINDOW_MS,
    type CatalogArrival,
    groupArrivals,
} from "../catalogMerge";

const FRESH_MS = 15 * 60 * 1000;
const UNAVAILABLE_FRESH_MS = 60 * 1000;

/**
 * Results stay fresh as long as the server caches them. A provider that could
 * not be used is asked again soon, because it can be back after a short outage.
 */
export function catalogFreshness(
    first: { available: boolean } | undefined,
): number {
    return first?.available === false ? UNAVAILABLE_FRESH_MS : FRESH_MS;
}
// Covers the time between an answer and the render that sees it.
const RENDER_GRACE_MS = 50;

/** A catalog page with the time that it reached the browser. */
export type StampedPage<Row> = CatalogPage<Row> & CatalogArrival<Row>;

/** Record when a page arrived, so that later pages never reorder shown rows. */
export async function stampArrival<Row>(
    reply: Promise<CatalogPage<Row>>,
    page = 1,
): Promise<StampedPage<Row>> {
    return { ...(await reply), page, receivedAt: Date.now() };
}

/**
 * Hold back the newest group of first pages until its window closes, because
 * another provider can still join it. Nothing waits once every provider has
 * answered its first page, so loading more never hides a row.
 */
export function useSettledArrivals<Row>(
    arrivals: readonly CatalogArrival<Row>[],
    isSearching: boolean,
): { settled: readonly CatalogArrival<Row>[]; isHolding: boolean } {
    const [closedAt, setClosedAt] = useState(0);
    const groups = useMemo(() => groupArrivals(arrivals), [arrivals]);
    const newest = groups.findLastIndex(
        ({ arrivals: [first] }) => first?.page === 1,
    );
    const startedAt = groups[newest]?.startedAt ?? 0;
    const isOpen = isSearching && startedAt > closedAt;

    useEffect(() => {
        if (!isOpen) return;
        const timer = setTimeout(
            () => setClosedAt(startedAt),
            ARRIVAL_WINDOW_MS + RENDER_GRACE_MS,
        );
        return () => clearTimeout(timer);
    }, [isOpen, startedAt]);

    const settled = useMemo(
        () =>
            isOpen
                ? groups.slice(0, newest).flatMap((group) => group.arrivals)
                : arrivals,
        [arrivals, groups, isOpen, newest],
    );
    return { settled, isHolding: isOpen };
}
