import { Loader2 } from "lucide-react";
import { SectionHeader } from "@/components/layout/SectionHeader";
import type { SoulseekResult } from "../types";
import { SoulseekSongsList } from "./SoulseekSongsList";

interface SoulseekResultsProps {
    results: SoulseekResult[];
    isSearching: boolean;
    downloadingFiles: Set<string>;
    onDownload: (result: SoulseekResult) => void;
}

function SoulseekPlaceholder() {
    return (
        <section>
            <SectionHeader
                title="Soulseek"
                rightAction={
                    <span
                        role="status"
                        className="inline-flex items-center gap-2 text-sm text-gray-400"
                    >
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Searching P2P network... (~45s)
                    </span>
                }
            />
            <div className="space-y-2">
                {[1, 2, 3].map((row) => (
                    <div
                        key={row}
                        className="flex items-center gap-4 p-3 rounded-lg bg-white/5 animate-pulse"
                    >
                        <div className="w-10 h-10 rounded bg-white/10" />
                        <div className="flex-1 space-y-2">
                            <div className="h-4 bg-white/10 rounded w-3/4" />
                            <div className="h-3 bg-white/10 rounded w-1/2" />
                        </div>
                    </div>
                ))}
            </div>
        </section>
    );
}

/** Files that Soulseek offers, or a placeholder while the slow search runs. */
export function SoulseekResults({
    results,
    isSearching,
    downloadingFiles,
    onDownload,
}: SoulseekResultsProps) {
    if (results.length > 0) {
        return (
            <section>
                <SoulseekSongsList
                    soulseekResults={results}
                    downloadingFiles={downloadingFiles}
                    onDownload={onDownload}
                />
            </section>
        );
    }
    return isSearching ? <SoulseekPlaceholder /> : null;
}
