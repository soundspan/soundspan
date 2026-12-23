import { useState } from "react";
import { toast } from "sonner";
import { useServerUnreachable } from "@/hooks/useServerUnreachable";
import { api } from "@/lib/api";
import type { AudioControlsContextType } from "@/lib/audio-controls-types";
import type { Track } from "@/lib/audio-state-context";

/** Queue artist radio without interrupting the song that seeded it. */
export function useArtistRadio(
    track: Track | null,
    setUpcoming: AudioControlsContextType["setUpcoming"],
    preferArtistName = false,
) {
    const [isRadioLoading, setIsRadioLoading] = useState(false);
    const isUnreachable = useServerUnreachable();

    async function handleStartRadio() {
        if (!track?.artist?.id) return;
        const { artist } = track;
        setIsRadioLoading(true);
        try {
            const { tracks } =
                preferArtistName && artist.name
                    ? await api.getRadioTracks("artist-name", artist.name)
                    : await api.getRadioTracks("artist", artist.id);
            const upcoming = tracks.filter((song) => song.id !== track.id);
            if (upcoming.length === 0) {
                toast.error(
                    "Not enough similar music in your library for artist radio",
                );
            } else if (setUpcoming(upcoming, false, track.id)) {
                toast.success(
                    `Playing ${artist.name} Radio (${upcoming.length} tracks)`,
                );
            }
        } catch {
            toast.error("Failed to start artist radio");
        } finally {
            setIsRadioLoading(false);
        }
    }
    const isRadioDisabled = isRadioLoading || isUnreachable;
    return { isRadioLoading, isRadioDisabled, handleStartRadio };
}
