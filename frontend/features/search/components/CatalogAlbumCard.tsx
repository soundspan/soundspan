import { memo, useState } from "react";
import Image from "next/image";
import { Disc3, Download, Loader2, Send } from "lucide-react";
import { api } from "@/lib/api";
import type { ExternalAlbum } from "../catalogMerge";
import type { useExternalAlbums } from "../hooks/useExternalAlbums";

const KIND_NAMES: Record<string, string> = { ep: "EP", single: "Single" };

interface CatalogAlbumCardProps {
    album: ExternalAlbum;
    index: number;
    actions: ReturnType<typeof useExternalAlbums>;
}

/** Release kind and year. An album without a year needs no label. */
function releaseDetails({ kind, year }: ExternalAlbum): string {
    return [KIND_NAMES[kind ?? ""], year].filter(Boolean).join(" • ");
}

/** An album from outside the library. MusicBrainz is asked only on a click. */
export const CatalogAlbumCard = memo(function CatalogAlbumCard({
    album,
    index,
    actions,
}: CatalogAlbumCardProps) {
    const [isBusy, setIsBusy] = useState(false);
    const { kind, openAlbum, addAlbum } = actions;
    const run = async (action: (album: ExternalAlbum) => Promise<void>) => {
        if (isBusy) return;
        setIsBusy(true);
        await action(album).finally(() => setIsBusy(false));
    };
    // Select a pending album again, so that it opens and not a later one.
    const open = () => void (isBusy ? openAlbum(album) : run(openAlbum));
    const verb = kind === "request-album" ? "Request" : "Add to library:";
    const details = releaseDetails(album);
    const addLabel = `${verb} ${album.title} by ${album.artist}${details && `, ${details}`}`;

    return (
        <div className="group relative h-full rounded-lg bg-surface-sunken p-4 transition-all hover:bg-surface-elevated">
            <button
                type="button"
                onClick={open}
                aria-busy={isBusy}
                data-tv-card
                data-tv-card-index={index}
                className="block w-full text-left"
            >
                <div className="relative mb-4 flex aspect-square items-center justify-center overflow-hidden rounded-md bg-surface-elevated">
                    {album.image ? (
                        <Image
                            src={api.getCoverArtUrl(album.image, 200)}
                            alt=""
                            fill
                            className="object-cover"
                            loading="lazy"
                            unoptimized
                        />
                    ) : (
                        <Disc3 className="h-12 w-12 text-gray-400" />
                    )}
                </div>
                <h3 className="mb-1 line-clamp-1 text-base font-bold text-white">
                    {album.title}
                </h3>
                {/* Long names end before the button in the corner. */}
                <div className={kind ? "pr-8" : undefined}>
                    <p className="line-clamp-1 text-sm text-gray-400">
                        {album.artist}
                    </p>
                    <p className="mt-1 h-4 text-xs text-gray-400">{details}</p>
                </div>
            </button>
            {kind && (
                <button
                    type="button"
                    // A disabled button would lose the focus of a remote.
                    aria-disabled={isBusy}
                    onClick={() => void run(addAlbum)}
                    data-tv-card
                    data-tv-card-index={index}
                    aria-label={addLabel}
                    title={
                        kind === "request-album" ? "Request" : "Add to library"
                    }
                    className="absolute bottom-3 right-3 rounded-full p-2 text-gray-400 transition-colors hover:text-white focus-visible:text-white"
                >
                    {isBusy ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                    ) : kind === "request-album" ? (
                        <Send className="h-4 w-4" />
                    ) : (
                        <Download className="h-4 w-4" />
                    )}
                </button>
            )}
        </div>
    );
});
