import { api } from "@/lib/api";
import type { AudioControlsContextType } from "@/lib/audio-controls-types";
import { frontendLogger } from "@/lib/logger";
import type { useToast } from "@/lib/toast-context";

/** Play a playlist station only for the listener who requested it. */
export async function playPlaylistRadio(
    playlistId: string,
    playTracks: AudioControlsContextType["playTracks"],
    toast: ReturnType<typeof useToast>["toast"],
) {
    const isCurrent = api.captureSession();
    toast.info("Starting playlist radio...");
    try {
        const { tracks } = await api.getRadioTracks("playlist", playlistId);
        if (!isCurrent()) return;
        if (!tracks.length) {
            toast.error("No radio tracks found for this playlist");
            return;
        }
        playTracks(tracks, 0);
        toast.success(`Playing ${tracks.length} radio tracks`);
    } catch {
        if (!isCurrent()) return;
        frontendLogger
            .child("PlaylistRadio")
            .error("Failed to start playlist radio");
        toast.error("Failed to start playlist radio");
    }
}
