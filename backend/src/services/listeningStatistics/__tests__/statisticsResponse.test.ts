import type { StatisticsTrack } from "../playableTracks";
import type { RankedRecording } from "../recordingRanking";
import type { UnplayableReason } from "../recordingCopy";
import {
    selectListed,
    toListeningStatistics,
    type Listening,
} from "../statisticsResponse";
import { byKey, copy, played } from "./fixtures";

type Facts = Parameters<typeof toListeningStatistics>[0];

const lastPlayedAt = new Date(Date.UTC(2026, 0, 1));
const unbounded = { start: null, end: null, firstDay: null, lastDay: null };

const ranked = (
    key: string,
    overrides: Parameters<typeof copy>[1] = {},
): RankedRecording => ({
    key,
    copy: copy(key, overrides),
    plays: 1,
    lastPlayedAt,
});

/** A history in which every recording has its own artist, album and play. */
function listeningTo(
    recordings: RankedRecording[],
    overrides: Partial<Listening> = {},
): Listening {
    const plays = recordings.map(({ key }) => played(key, 1));
    return {
        copies: byKey(...recordings.map((recording) => recording.copy)),
        allPlays: plays,
        plays,
        unidentified: [],
        recordings,
        discoveries: [],
        firstPlayedAt: lastPlayedAt,
        ...overrides,
    };
}

const respond = (listening: Listening, facts: Partial<Facts> = {}) =>
    toListeningStatistics({
        request: { period: "all", timezone: "UTC" },
        period: unbounded,
        firstDay: "2026-01-01",
        listening,
        tracks: new Map(),
        trend: { unit: "day", buckets: [] },
        totals: { plays: 12, listeningDays: 3 },
        libraryRecordings: 40,
        ...facts,
    });

const many = (count: number) =>
    Array.from({ length: count }, (_unused, index) =>
        ranked(`library:${String(index).padStart(2, "0")}`),
    );

describe("selectListed", () => {
    it.each([
        [0, 0],
        [5, 5],
        [12, 5],
    ])("lists at most 10 of %i recordings", (count, discoveries) => {
        const listed = selectListed({
            recordings: many(count),
            discoveries: many(count),
        });
        expect(listed.recordings).toHaveLength(Math.min(count, 10));
        expect(listed.discoveries).toHaveLength(discoveries);
        expect(listed.recordings).toEqual(many(count).slice(0, 10));
    });
});

describe("toListeningStatistics", () => {
    it("counts everything but lists only the top", () => {
        const recordings = many(12);
        const result = respond(
            listeningTo(recordings, {
                discoveries: recordings.slice(0, 7),
                unidentified: [{ source: "unknown", plays: 2 }],
            }),
        );
        expect(result.totals).toEqual({
            plays: 12,
            recordings: 12,
            artists: 12,
            albums: 12,
            listeningDays: 3,
        });
        expect(result.top.recordings).toHaveLength(10);
        expect(result.top.artists).toHaveLength(10);
        expect(result.top.albums).toHaveLength(10);
        expect(result.discoveries.count).toBe(7);
        expect(result.discoveries.recordings).toHaveLength(5);
        expect(result.coverage).toEqual({ played: 12, total: 40 });
        expect(result.sources).toMatchObject({ local: 12, unknown: 2 });
        expect(result.dataQuality.playsWithoutRecording).toBe(2);
        expect(result.history).toEqual({ firstDay: "2026-01-01" });
    });

    it.each([
        [{ period: "year", year: 2025 } as const, "year", 2025],
        [{ period: "30d" } as const, "30d", null],
    ])("describes the request %j", (request, kind, year) => {
        const { period } = respond(listeningTo([]), {
            request: { ...request, timezone: "Asia/Tokyo" },
        });
        expect(period).toEqual({
            ...unbounded,
            kind,
            year,
            timezone: "Asia/Tokyo",
        });
    });

    it.each<[UnplayableReason | null, RegExp | null]>([
        [null, null],
        ["track_removed", /removed from the library/],
        ["peer_offline", /offline/],
        ["provider_disconnected", /not connected/],
        ["recording_deleted", /no longer exists/],
    ])("explains playback for the reason %s", (reason, message) => {
        const recording = ranked("library:a", { unplayableReason: reason });
        const [listed] = respond(listeningTo([recording])).top.recordings;
        expect(listed.playback.isPlayable).toBe(reason === null);
        expect(listed.playback.reason).toBe(reason);
        if (message) expect(listed.playback.message).toMatch(message);
        else expect(listed.playback.message).toBeNull();
    });

    it("plays the representative copy under the recording's own id", () => {
        const recording = {
            ...ranked("library:played"),
            copy: copy("tidal:42", { source: "tidal", library: null }),
        };
        const track = { id: "tidal:42" } as StatisticsTrack;
        const [listed] = respond(listeningTo([recording]), {
            tracks: new Map([["tidal:42", track]]),
        }).top.recordings;
        expect(listed).toMatchObject({
            id: "library:played",
            source: "tidal",
            title: "Title of tidal:42",
        });
        expect(listed.track).toBe(track);
    });

    it("lists a deleted track without names or a track", () => {
        const recording = ranked("library:gone", {
            isStored: false,
            title: null,
            artist: null,
            album: null,
            library: null,
        });
        const { top, totals } = respond(listeningTo([recording]));
        expect(top.recordings[0]).toMatchObject({
            title: null,
            artistName: null,
            albumTitle: null,
            track: null,
        });
        expect(totals).toMatchObject({ recordings: 1, artists: 0, albums: 0 });
    });

    it("exposes ranked artists and albums by id, not by internal key", () => {
        const { top } = respond(listeningTo([ranked("library:a")]));
        for (const item of [...top.artists, ...top.albums]) {
            expect(item).toHaveProperty("id");
            expect(item).not.toHaveProperty("key");
        }
    });
});
