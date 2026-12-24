import { useEffect, useRef } from "react";

// Start loading before the listener reaches the end of the list.
const PRELOAD_MARGIN = "800px";

/**
 * Load the next page while the returned element is near the screen. The check
 * repeats after each page, because a page of repeats adds few rows.
 */
export function useLoadMoreOnScroll(
    canLoad: boolean,
    rowCount: number,
    loadMore: () => void,
) {
    const target = useRef<HTMLDivElement>(null);
    const latestLoad = useRef(loadMore);
    useEffect(() => {
        latestLoad.current = loadMore;
    });

    useEffect(() => {
        const element = target.current;
        if (!canLoad || !element) return;
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting))
                    latestLoad.current();
            },
            {
                root: element.closest("[data-app-scroll-container]"),
                rootMargin: PRELOAD_MARGIN,
            },
        );
        observer.observe(element);
        return () => observer.disconnect();
    }, [canLoad, rowCount]);

    return target;
}
