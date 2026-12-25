"use client";

import { useRef } from "react";
import {
    CarouselItem,
    HorizontalCarousel,
} from "@/components/ui/HorizontalCarousel";
import type { ReleaseItem } from "@/lib/api/recommendations";
import { useReleaseAcquisition } from "../hooks/useReleaseAcquisition";
import { useHideRelease } from "../hooks/useReleases";
import { ReleaseCard } from "./ReleaseCard";

interface ReleaseCollectionProps {
    /** Name of the group for screen readers. */
    label: string;
    layout: "carousel" | "grid";
    releases: ReleaseItem[];
}

/** Release cards in one row or in a grid. */
export function ReleaseCollection({
    label,
    layout,
    releases,
}: ReleaseCollectionProps) {
    const group = useRef<HTMLDivElement>(null);
    const acquisition = useReleaseAcquisition();
    const { mutate } = useHideRelease();
    // The focused button leaves with its card, so the group takes the focus.
    const hide = (release: ReleaseItem) =>
        mutate(release, {
            onSuccess: () => group.current?.focus({ preventScroll: true }),
        });
    const cards = releases.map((release, index) => (
        <ReleaseCard
            key={release.albumMbid}
            release={release}
            index={index}
            acquisition={acquisition}
            onHide={hide}
        />
    ));
    return (
        <div
            ref={group}
            tabIndex={-1}
            role="group"
            aria-label={label}
            className="outline-none"
        >
            {layout === "carousel" ? (
                <HorizontalCarousel>
                    {cards.map((card) => (
                        <CarouselItem key={card.key}>{card}</CarouselItem>
                    ))}
                </HorizontalCarousel>
            ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
                    {cards}
                </div>
            )}
        </div>
    );
}
