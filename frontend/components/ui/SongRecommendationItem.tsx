import { ThumbsDown } from "lucide-react";
import { toast } from "sonner";
import { TrackMenuButton } from "@/components/ui/TrackMenuButton";
import {
    buildPreferenceMetadata,
    useTrackPreference,
} from "@/hooks/useTrackPreference";
import { api, type TrackPreferenceSignal } from "@/lib/api";
import type { Track } from "@/lib/audio-state-context";

/**
 * Menu item that keeps a song out of recommendations, or lets it back in. The
 * toast offers to undo it. The toast can outlast a sign-out, so a later
 * listener's session is left alone.
 */
export function SongRecommendationItem({
    track,
    trackId,
    onSelect,
}: {
    track: Track;
    trackId: string;
    onSelect: () => void;
}) {
    const { preference, signal, setSignal, readSignal, isSaving } =
        useTrackPreference(
            trackId,
            buildPreferenceMetadata({ ...track, id: trackId }),
        );
    const isDisliked = signal === "thumbs_down";

    const save = async (next: TrackPreferenceSignal): Promise<boolean> => {
        try {
            await setSignal(next);
            return true;
        } catch {
            toast.error(`Could not change recommendations for ${track.title}`);
            return false;
        }
    };
    const allow = async () => {
        if (await save("clear")) {
            toast.success(`${track.title} can be recommended again`);
        }
    };
    const dislike = async () => {
        const isCurrent = api.captureSession();
        if (!(await save("thumbs_down")) || !isCurrent()) return;
        toast.success(`${track.title} will not be recommended`, {
            action: {
                label: "Undo",
                // A like that the dislike replaced comes back too. A choice
                // made after the dislike stays.
                onClick: () => {
                    if (isCurrent() && readSignal() === "thumbs_down") {
                        void save(signal);
                    }
                },
            },
        });
    };

    return (
        <TrackMenuButton
            onClick={(event) => {
                event.stopPropagation();
                onSelect();
                void (isDisliked ? allow() : dislike());
            }}
            // Until the stored signal is known, an undo could lose a like.
            disabled={!preference || isSaving}
            className="disabled:text-gray-500"
            icon={<ThumbsDown className="h-4 w-4" />}
            label={
                isDisliked
                    ? "Recommend this song again"
                    : "Don't recommend this song"
            }
        />
    );
}
