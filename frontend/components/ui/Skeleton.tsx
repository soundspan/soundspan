"use client";

import { CarouselItem } from "@/components/ui/HorizontalCarousel";
import { cn } from "@/utils/cn";

interface SkeletonProps {
    className?: string;
}

/**
 * Renders the Skeleton component.
 */
export function Skeleton({ className }: SkeletonProps) {
    return (
        <div
            className={cn(
                "animate-pulse bg-surface-hover rounded-sm",
                className,
            )}
        />
    );
}

/**
 * Renders the ArtistCardSkeleton component.
 */
export function ArtistCardSkeleton({ count = 6 }: { count?: number }) {
    return (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
            {Array.from({ length: count }).map((_, i) => (
                <div
                    key={i}
                    className="bg-gradient-to-br from-surface-sunken to-surface-raised border border-surface-active rounded-sm p-4"
                >
                    <Skeleton className="aspect-square w-full mb-3" />
                    <Skeleton className="h-4 w-3/4 mb-2" />
                    <Skeleton className="h-3 w-1/2" />
                </div>
            ))}
        </div>
    );
}

/**
 * Renders the AlbumCardSkeleton component.
 */
export function AlbumCardSkeleton({ count = 6 }: { count?: number }) {
    return (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
            {Array.from({ length: count }).map((_, i) => (
                <div
                    key={i}
                    className="bg-gradient-to-br from-surface-sunken to-surface-raised border border-surface-active rounded-sm p-4"
                >
                    <Skeleton className="aspect-square w-full mb-3" />
                    <Skeleton className="h-4 w-full mb-2" />
                    <Skeleton className="h-3 w-2/3 mb-1" />
                    <Skeleton className="h-3 w-1/3" />
                </div>
            ))}
        </div>
    );
}

/** One row of cards in a HorizontalCarousel. Circles are artists, squares are albums with an action. */
export function CarouselSkeleton({
    shape,
    count = 10,
}: {
    shape: "circle" | "square";
    count?: number;
}) {
    return (
        <div aria-hidden="true" className="flex gap-3 overflow-hidden">
            {Array.from({ length: count }).map((_, i) => (
                <CarouselItem key={i} className="p-3">
                    <Skeleton
                        className={cn(
                            "aspect-square w-full mb-3",
                            shape === "circle" ? "rounded-full" : "rounded-md",
                        )}
                    />
                    {shape === "square" && (
                        <Skeleton className="h-6 w-20 mb-1.5 rounded-full" />
                    )}
                    <Skeleton className="h-5 w-3/4" />
                    <Skeleton className="h-4 w-full mt-0.5" />
                    {shape === "square" && (
                        <Skeleton className="h-4 w-1/2 mt-0.5" />
                    )}
                </CarouselItem>
            ))}
        </div>
    );
}

/**
 * Renders the TrackListSkeleton component.
 */
export function TrackListSkeleton({ count = 10 }: { count?: number }) {
    return (
        <div className="bg-surface-raised border border-surface-active rounded-sm divide-y divide-surface-active">
            {Array.from({ length: count }).map((_, i) => (
                <div key={i} className="flex items-center gap-4 px-4 py-3">
                    <Skeleton className="w-8 h-4" />
                    <Skeleton className="w-12 h-12 flex-shrink-0" />
                    <div className="flex-1 space-y-2">
                        <Skeleton className="h-4 w-48" />
                        <Skeleton className="h-3 w-32" />
                    </div>
                    <Skeleton className="h-4 w-12" />
                </div>
            ))}
        </div>
    );
}

/**
 * Renders the HeroSkeleton component.
 */
export function HeroSkeleton() {
    return (
        <div className="relative bg-gradient-to-b from-blue-900/20 to-transparent">
            <div className="max-w-7xl mx-auto px-4 md:px-8 py-12">
                <div className="flex flex-col md:flex-row items-end gap-6">
                    <Skeleton className="w-48 h-48 flex-shrink-0" />
                    <div className="flex-1 pb-2 space-y-4 w-full">
                        <Skeleton className="h-6 w-20" />
                        <Skeleton className="h-12 w-3/4 max-w-md" />
                        <Skeleton className="h-4 w-48" />
                    </div>
                </div>
            </div>
        </div>
    );
}
