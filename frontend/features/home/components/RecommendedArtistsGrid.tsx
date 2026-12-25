"use client";

import Image from "next/image";
import Link from "next/link";
import { memo, useCallback, useRef } from "react";
import { Music } from "lucide-react";
import {
    CarouselItem,
    HorizontalCarousel,
} from "@/components/ui/HorizontalCarousel";
import { NotInterestedButton } from "@/components/ui/NotInterestedButton";
import { useNearViewport } from "@/hooks/useNearViewport";
import { api } from "@/lib/api";
import type { SuggestedArtist } from "@/lib/api/recommendations";
import { getArtistHref } from "@/utils/artistRoute";
import {
    useHideSuggestion,
    useSuggestionImage,
} from "../hooks/useArtistSuggestions";

/** Say why an artist is suggested. */
export function describeSuggestionReason({
    reason,
    reasonArtist,
}: Pick<SuggestedArtist, "reason" | "reasonArtist">): string {
    switch (reason) {
        case "played":
            return `Because you play ${reasonArtist}`;
        case "liked":
            return `Because you like ${reasonArtist}`;
        case "picked":
            return `Because you picked ${reasonArtist}`;
        default:
            return `Because ${reasonArtist} is in your library`;
    }
}

function SuggestionPicture({ artist }: { artist: SuggestedArtist }) {
    const { ref, isNear } = useNearViewport<HTMLDivElement>(
        artist.coverPending,
    );
    const image = useSuggestionImage(artist, isNear);
    return (
        <div
            ref={ref}
            className="aspect-square bg-surface-highlight rounded-full mb-3 flex items-center justify-center overflow-hidden relative shadow-lg"
        >
            {image ? (
                <Image
                    src={api.getCoverArtUrl(image, 300)}
                    alt=""
                    fill
                    sizes="180px"
                    className="object-cover group-hover:scale-105 transition-transform duration-300"
                    unoptimized
                />
            ) : (
                <Music className="w-10 h-10 text-gray-400" />
            )}
        </div>
    );
}

interface SuggestionCardProps {
    artist: SuggestedArtist;
    index: number;
    onHide: (artist: SuggestedArtist) => void;
}

const SuggestionCard = memo(function SuggestionCard({
    artist,
    index,
    onHide,
}: SuggestionCardProps) {
    const href =
        getArtistHref({ mbid: artist.mbid, name: artist.name }) ?? "/artist";
    const reason = describeSuggestionReason(artist);
    return (
        <CarouselItem>
            <div className="group relative rounded-md hover:bg-white/5 transition-colors">
                <Link
                    href={href}
                    data-tv-card
                    data-tv-card-index={index}
                    className="block p-3"
                >
                    <SuggestionPicture artist={artist} />
                    <h3 className="text-sm font-semibold text-white truncate">
                        {artist.name}
                    </h3>
                    <p
                        className="text-xs text-gray-400 mt-0.5 line-clamp-2"
                        title={reason}
                    >
                        {reason}
                    </p>
                </Link>
                <NotInterestedButton
                    name={artist.name}
                    onClick={() => onHide(artist)}
                />
            </div>
        </CarouselItem>
    );
});

/** Artists outside the library that fit the listener. */
export function RecommendedArtistsGrid({
    artists,
}: {
    artists: SuggestedArtist[];
}) {
    const { mutate } = useHideSuggestion();
    const shelf = useRef<HTMLDivElement>(null);
    // The focused button leaves with its card, so the shelf takes the focus.
    const hide = useCallback(
        (artist: SuggestedArtist) =>
            mutate(artist, {
                onSuccess: () => shelf.current?.focus({ preventScroll: true }),
            }),
        [mutate],
    );
    return (
        <div
            ref={shelf}
            tabIndex={-1}
            role="group"
            aria-label="Recommended artists"
            className="outline-none"
        >
            <HorizontalCarousel>
                {artists.map((artist, index) => (
                    <SuggestionCard
                        key={artist.id}
                        artist={artist}
                        index={index}
                        onHide={hide}
                    />
                ))}
            </HorizontalCarousel>
        </div>
    );
}
