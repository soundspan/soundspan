import { useEffect, useRef, useState } from "react";

const PREFETCH_ROOT_MARGIN = "320px";

/**
 * Reports once an element comes near the viewport, so that its picture can
 * load just before it is needed. Observes only while `enabled`.
 */
export function useNearViewport<T extends Element>(enabled: boolean) {
    const ref = useRef<T | null>(null);
    const [isNear, setIsNear] = useState(false);

    useEffect(() => {
        const target = ref.current;
        if (!enabled || isNear || !target) return;
        if (typeof IntersectionObserver === "undefined") {
            const timer = setTimeout(() => setIsNear(true), 0);
            return () => clearTimeout(timer);
        }
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting)) {
                    setIsNear(true);
                }
            },
            { rootMargin: PREFETCH_ROOT_MARGIN },
        );
        observer.observe(target);
        return () => observer.disconnect();
    }, [enabled, isNear]);

    return { ref, isNear };
}
