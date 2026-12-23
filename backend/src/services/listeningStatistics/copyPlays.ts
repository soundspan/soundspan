import { playTrackKey } from "../playTrackKey";
import type { UnidentifiedPlays } from "./listeningInsights";
import type { PlayTallies, StoredTrackTally } from "./playTallies";
import type { RecordingCatalog } from "./recordingCatalog";
import type { CopyPlays } from "./recordingCopy";
import { goneSource } from "./recordingCopyMapping";

type ProviderKeys = Pick<RecordingCatalog, "tidalKeys" | "youtubeKeys">;

function mergePlays(known: CopyPlays | undefined, added: CopyPlays): CopyPlays {
    if (!known) return added;
    const { key, firstPlayedAt, lastPlayedAt } = added;
    return {
        key,
        plays: known.plays + added.plays,
        firstPlayedAt:
            known.firstPlayedAt < firstPlayedAt
                ? known.firstPlayedAt
                : firstPlayedAt,
        lastPlayedAt:
            known.lastPlayedAt > lastPlayedAt
                ? known.lastPlayedAt
                : lastPlayedAt,
    };
}

function storedTrackKey(
    { tidalKeys, youtubeKeys }: ProviderKeys,
    { trackId, trackTidalId, trackYtMusicId }: StoredTrackTally,
): string {
    if (trackId) return playTrackKey({ source: "local", trackId });
    const key =
        tidalKeys.get(trackTidalId ?? "") ??
        youtubeKeys.get(trackYtMusicId ?? "");
    if (!key) throw new Error("A play references an unknown track");
    return key;
}

/**
 * Adds up plays per track key. Plays of a deleted provider track share the key
 * of the row that replaced it. Plays without a key cannot be identified.
 */
export function resolveCopyPlays(
    providerKeys: ProviderKeys,
    { stored, gone }: PlayTallies,
): { plays: CopyPlays[]; unidentified: UnidentifiedPlays[] } {
    const byKey = new Map<string, CopyPlays>();
    const unidentified: UnidentifiedPlays[] = [];
    const add = (key: string, tally: Omit<CopyPlays, "key">) => {
        const { plays, firstPlayedAt, lastPlayedAt } = tally;
        const added = { key, plays, firstPlayedAt, lastPlayedAt };
        byKey.set(key, mergePlays(byKey.get(key), added));
    };
    for (const tally of stored) {
        add(storedTrackKey(providerKeys, tally), tally);
    }
    for (const tally of gone) {
        const { trackKey, plays } = tally;
        if (trackKey) add(trackKey, tally);
        else unidentified.push({ source: goneSource(tally), plays });
    }
    return { plays: [...byKey.values()], unidentified };
}
