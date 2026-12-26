"use client";

/** Shelves of music outside the library, picked for one listener. */

import { SectionHeader } from "@/components/layout/SectionHeader";
import { CarouselSkeleton } from "@/components/ui/Skeleton";
import { RecommendedArtistsGrid } from "@/features/home/components/RecommendedArtistsGrid";
import { ReleaseCollection } from "@/features/releases/components/ReleaseCollection";
import type { ReleaseItem, SuggestedArtist } from "@/lib/api/recommendations";

interface PersonalShelvesProps {
    recommended: SuggestedArtist[];
    isRecommendedLoading: boolean;
    newReleases: ReleaseItem[];
    isNewReleasesLoading: boolean;
}

/**
 * Recommended For You and New Releases For You. A loading shelf keeps its
 * place, so the sections below it do not jump when the answer arrives.
 */
export function PersonalShelves({
    recommended,
    isRecommendedLoading,
    newReleases,
    isNewReleasesLoading,
}: PersonalShelvesProps) {
    return (
        <>
            {(recommended.length > 0 || isRecommendedLoading) && (
                <section aria-busy={isRecommendedLoading}>
                    <SectionHeader title="Recommended For You" />
                    {isRecommendedLoading ? (
                        <CarouselSkeleton shape="circle" />
                    ) : (
                        <RecommendedArtistsGrid artists={recommended} />
                    )}
                </section>
            )}
            {(newReleases.length > 0 || isNewReleasesLoading) && (
                <section aria-busy={isNewReleasesLoading}>
                    <SectionHeader
                        title="New Releases For You"
                        // A focused link must not vanish with an empty answer.
                        showAllHref={
                            isNewReleasesLoading ? undefined : "/releases"
                        }
                    />
                    {isNewReleasesLoading ? (
                        <CarouselSkeleton shape="square" />
                    ) : (
                        <ReleaseCollection
                            label="New releases"
                            layout="carousel"
                            releases={newReleases}
                        />
                    )}
                </section>
            )}
        </>
    );
}
