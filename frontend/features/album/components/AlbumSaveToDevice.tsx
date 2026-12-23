import { MonitorDown } from "lucide-react";
import { TrackMenuButton } from "@/components/ui/TrackOverflowMenu";
import { SaveToDeviceButton } from "@/features/device-library/components/SaveToDeviceButton";
import { useSaveToDevice } from "@/features/device-library/hooks/useSaveToDevice";
import { canSaveTrack } from "@/lib/deviceLibrary/transferPolicy";
import { toAlbumOrder, toAlbumPlaybackTrack } from "../albumPlayback";
import type { Album, Track } from "../types";

/** Saves the album's local tracks to this device. */
export function AlbumSaveToDevice({ album }: { album: Album }) {
    const tracks = album.tracks ?? [];
    return (
        <SaveToDeviceButton
            tracks={tracks.map((track) => toAlbumPlaybackTrack(track, album))}
            albumOrder={toAlbumOrder(tracks)}
        />
    );
}

/** Menu item that saves one track of an album to this device. */
export function SaveTrackMenuItem({
    track,
    album,
}: {
    track: Track;
    album: Album;
}) {
    const save = useSaveToDevice();
    const playbackTrack = toAlbumPlaybackTrack(track, album);
    if (!canSaveTrack(playbackTrack)) return null;
    return (
        <TrackMenuButton
            onClick={(event) => {
                event.stopPropagation();
                void save([playbackTrack], {
                    albumOrder: toAlbumOrder([track]),
                });
            }}
            icon={<MonitorDown className="h-4 w-4" />}
            label="Save to this device"
        />
    );
}
