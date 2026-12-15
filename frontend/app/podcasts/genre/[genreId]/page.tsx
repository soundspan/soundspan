"use client";

import { useRef, type Ref } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { Mic2, ArrowLeft } from "lucide-react";
import { api } from "@/lib/api";
import type { PodcastDiscoveryItem } from "@/lib/api/podcasts";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { PageHeader } from "@/components/layout/PageHeader";
import { usePodcastGenre } from "@/features/podcast/hooks/usePodcastGenre";

const GENRES = new Map([
    ["1303", "Comedy"],
    ["1324", "Society & Culture"],
    ["1489", "News"],
    ["1488", "True Crime"],
    ["1321", "Business"],
    ["1545", "Sports"],
    ["1502", "Leisure"],
]);

const focusStyle =
    "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-4 focus-visible:outline-white";

function Cover({ url }: Readonly<{ url?: string }>) {
    return (
        <div className="relative w-full aspect-square bg-surface-elevated rounded-full mb-3 overflow-hidden">
            {url ? (
                <Image
                    src={api.getCoverArtUrl(url, 300)}
                    alt=""
                    fill
                    sizes="(max-width: 640px) 50vw, (max-width: 768px) 33vw, (max-width: 1024px) 25vw, 20vw"
                    className="object-cover group-hover:scale-105 transition-transform"
                    unoptimized
                />
            ) : (
                <div className="w-full h-full flex items-center justify-center">
                    <Mic2
                        aria-hidden="true"
                        className="w-16 h-16 text-gray-400"
                    />
                </div>
            )}
        </div>
    );
}

function PodcastLink({
    show,
    ref,
}: Readonly<{ show: PodcastDiscoveryItem; ref?: Ref<HTMLAnchorElement> }>) {
    return (
        <Link
            ref={ref}
            href={`/podcasts/${show.id}`}
            prefetch={false}
            className={`${focusStyle} min-w-0 bg-gradient-to-br from-surface-sunken to-surface-sunken hover:from-surface-elevated hover:to-surface-hover transition-all p-4 rounded-lg group border border-surface-active`}
        >
            <Cover url={show.coverUrl} />
            <h2 className="font-bold text-white truncate text-sm">
                {show.title}
            </h2>
            <p className="text-xs text-gray-400 truncate">{show.author}</p>
        </Link>
    );
}

function ResultsStatus({
    query,
    onRetry,
}: Readonly<{
    query: Pick<
        ReturnType<typeof usePodcastGenre>,
        "isError" | "isPaused" | "isFetching" | "hasNextPage" | "shows"
    >;
    onRetry: () => void;
}>) {
    if (query.isPaused)
        return (
            <p role="status" className="py-8 text-center">
                Waiting for a connection…
            </p>
        );
    if (query.isError)
        return (
            <div className="py-8 text-center">
                <p role="alert">Could not load podcasts.</p>
                <button
                    type="button"
                    className={`${focusStyle} p-3 underline`}
                    onClick={onRetry}
                >
                    Try again
                </button>
            </div>
        );
    if (query.isFetching)
        return (
            <div
                role="status"
                className="flex justify-center items-center py-8"
            >
                <span className="sr-only">Loading podcasts</span>
                <GradientSpinner size="md" />
            </div>
        );
    if (query.hasNextPage) return null;
    return (
        <p role="status" className="text-center py-8 text-gray-400">
            {query.shows.length
                ? "No more podcasts to load"
                : "No podcasts found"}
        </p>
    );
}

function GenreResults({ id, name }: Readonly<{ id: number; name: string }>) {
    const { end: endRef, ...query } = usePodcastGenre(id);
    const { shows } = query;
    const previous = useRef<HTMLAnchorElement>(null);
    const count = shows.length;
    function retry() {
        // The retry button disappears. Resume tab order at the last known link.
        previous.current?.focus({ preventScroll: true });
        void query.retry({ cancelRefetch: false });
    }

    return (
        <div className="min-h-screen bg-gradient-to-b from-black to-surface-sunken text-white p-6 md:p-8">
            <Link
                href="/podcasts"
                prefetch={false}
                ref={count === 0 ? previous : undefined}
                className={`${focusStyle} inline-flex items-center gap-2 text-gray-400 hover:text-white transition-colors mb-4`}
            >
                <ArrowLeft aria-hidden="true" className="w-5 h-5" />
                Back to Podcasts
            </Link>
            <PageHeader
                title={name}
                subtitle={`${count} podcast${count === 1 ? "" : "s"}`}
                icon={Mic2}
            />
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-6">
                {shows.map((show, index) => (
                    <PodcastLink
                        key={show.id}
                        show={show}
                        ref={index === count - 1 ? previous : undefined}
                    />
                ))}
            </div>
            <ResultsStatus query={query} onRetry={retry} />
            <div ref={endRef} className="h-20" />
        </div>
    );
}

/** Display the selected discovery genre and its podcast preview links. */
export default function GenrePage() {
    const { genreId } = useParams<{ genreId: string }>();
    const name = GENRES.get(genreId);
    if (!name) {
        return (
            <div className="flex items-center justify-center h-screen">
                <p className="text-white">Genre not found</p>
            </div>
        );
    }
    return <GenreResults key={genreId} id={Number(genreId)} name={name} />;
}
