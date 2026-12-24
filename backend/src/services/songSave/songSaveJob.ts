import type { SongSaveProvider } from "../../metrics/songSaveMetrics";

/** Bull job name for the decision about one finished play. */
export const SONG_SAVE_JOB_NAME = "song-save";

/** Bull payload of a save decision. It names the play and nothing else. */
export interface SongSavePayload {
    playId: string;
    /** Labels the failure metric when the play cannot be read. */
    provider: SongSaveProvider;
}
