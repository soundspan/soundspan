"use client";

import { useMutation } from "@tanstack/react-query";
import { Play } from "lucide-react";
import { SectionHeader } from "@/components/layout/SectionHeader";
import { Button } from "@/components/ui/Button";
import { PeerBadge } from "@/components/ui/PeerBadge";
import { api } from "@/lib/api";
import { useAudioControls } from "@/lib/audio-controls-context";
import type { Track } from "@/lib/audio-state-context";
import { isEmptyDraft, toChoicesInput, type TasteDraft } from "../tasteDraft";

function PreviewTracks({ tracks }: { tracks: Track[] }) {
    const { playTracks } = useAudioControls();
    if (tracks.length === 0) {
        return (
            <p className="mt-3 text-sm text-white/60">
                No playable tracks match these choices. Pick something else and
                preview again.
            </p>
        );
    }
    return (
        <div className="mt-4">
            <Button
                variant="primary"
                className="min-h-10"
                onClick={() => playTracks(tracks, 0)}
            >
                <Play className="mr-2 h-4 w-4" aria-hidden="true" />
                Play preview
            </Button>
            <ol className="mt-3 space-y-2">
                {tracks.map((track) => (
                    <li
                        key={track.id}
                        className="flex min-w-0 items-center gap-2 text-sm"
                    >
                        <span className="min-w-0 truncate text-white">
                            {track.title}
                            <span className="text-white/60">
                                {" "}
                                · {track.artist.name}
                            </span>
                        </span>
                        {track.peer && (
                            <PeerBadge
                                peerName={track.peer.name}
                                online={track.peer.online}
                            />
                        )}
                    </li>
                ))}
            </ol>
        </div>
    );
}

/** Sample tracks for the current picks without saving them. */
export function TastePreview({ draft }: { draft: TasteDraft }) {
    const preview = useMutation({
        mutationFn: (sampled: TasteDraft) =>
            api.previewListeningChoices(toChoicesInput(sampled)),
    });
    // A result belongs to the picks it was made from.
    const isCurrent = preview.variables === draft;
    return (
        <section aria-label="Preview" className="mb-8">
            <SectionHeader
                title="Preview"
                size="sm"
                description="Hear a sample before you save. Tracks you play count as normal listening."
            />
            <Button
                className="min-h-10"
                disabled={isEmptyDraft(draft)}
                isLoading={preview.isPending}
                onClick={() => preview.mutate(draft)}
            >
                Preview choices
            </Button>
            {isCurrent && preview.isError && (
                <p role="alert" className="mt-3 text-sm text-red-300">
                    Could not build a preview. Try again.
                </p>
            )}
            {isCurrent && preview.data && (
                <PreviewTracks tracks={preview.data} />
            )}
        </section>
    );
}
