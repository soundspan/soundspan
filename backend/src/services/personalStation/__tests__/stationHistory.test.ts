jest.mock("../../../utils/db", () => ({ prisma: {} }));

import type { TrackIdentityRow } from "../recordingIdentity";
import { matchServed, toHeardPlay } from "../stationHistory";

const track = (id: string): TrackIdentityRow => ({
    id,
    dedupOfTrackId: null,
    recordingMbid: `mbid-${id}`,
    audioHash: null,
    mappings: [],
});
const provider = (id: string, trackId: string | null = null) => ({
    id,
    mappings: [{ trackId }],
});

it("matches queue items by their source, in queue order", () => {
    // The same id can exist in two sources.
    const served = matchServed(
        [
            { source: "youtube", id: "7" },
            { source: "library", id: "unknown" },
            { source: "tidal", id: "7" },
            { source: "library", id: "a" },
        ],
        {
            library: [track("a")],
            tidal: [{ ...provider("t", "x"), tidalId: 7 }],
            youtube: [{ ...provider("y"), videoId: "7" }],
        },
    );
    expect(served).toEqual([
        ["youtube:y"],
        ["tidal:t", "track:x"],
        ["track:a", "mbid:mbid-a"],
    ]);
});

it("describes a play by the row it names", () => {
    const playedAt = new Date(1_000);
    const none = { track: null, trackTidal: null, trackYtMusic: null };
    expect(toHeardPlay({ ...none, playedAt, track: track("a") })).toEqual({
        playedAt: 1_000,
        keys: ["track:a", "mbid:mbid-a"],
    });
    expect(
        toHeardPlay({ ...none, playedAt, trackTidal: provider("t") }).keys,
    ).toEqual(["tidal:t"]);
    expect(
        toHeardPlay({ ...none, playedAt, trackYtMusic: provider("y") }).keys,
    ).toEqual(["youtube:y"]);
    expect(toHeardPlay({ ...none, playedAt }).keys).toEqual([]);
});
