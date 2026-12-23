import {
    providerIdentityKeys,
    trackIdentityKeys,
    type TrackIdentityRow,
} from "../recordingIdentity";
import {
    mergeRecordings,
    resolveStationEnergy,
    splitDisliked,
} from "../stationCandidates";
import { song } from "./stationFixtures";

const row = (
    id: string,
    fields: Partial<TrackIdentityRow> = {},
): TrackIdentityRow => ({
    id,
    dedupOfTrackId: null,
    recordingMbid: null,
    audioHash: null,
    mappings: [],
    ...fields,
});
const fromRow = (
    id: string,
    fields: Partial<TrackIdentityRow>,
    extra: Parameters<typeof song>[1] = {},
) => song(id, { keys: trackIdentityKeys(row(id, fields)), ...extra });
const idsOf = (tracks: { id: string }[]) => tracks.map(({ id }) => id);

describe("recordings with several copies", () => {
    it.each([
        ["a federation link", { dedupOfTrackId: "local" }],
        ["a MusicBrainz recording", { recordingMbid: "m" }],
        ["an audio hash", { audioHash: "h" }],
        [
            "a provider mapping",
            { mappings: [{ trackTidalId: "t", trackYtMusicId: null }] },
        ],
    ])("keeps the local copy when %s joins them", (_name, identity) => {
        const local = fromRow("local", {
            recordingMbid: "m",
            audioHash: "h",
            mappings: [{ trackTidalId: "t", trackYtMusicId: null }],
        });
        const peer = fromRow("peer", identity, { source: "peer" });
        const { candidates, suppressedIds } = mergeRecordings([peer, local]);
        expect(idsOf(candidates)).toEqual(["local"]);
        expect(suppressedIds).toEqual(["peer"]);
    });

    it("joins copies that are linked only through a third one", () => {
        const { candidates } = mergeRecordings([
            fromRow("one", { recordingMbid: "m" }),
            fromRow("two", { audioHash: "h" }),
            fromRow("link", { recordingMbid: "m", audioHash: "h" }),
        ]);
        expect(candidates).toHaveLength(1);
    });

    it("joins TIDAL and YouTube Music rows that are mapped without a track", () => {
        const mapping = {
            trackId: null,
            trackTidalId: "t",
            trackYtMusicId: "y",
        };
        const { candidates } = mergeRecordings([
            song("yt:y", {
                source: "youtube",
                keys: providerIdentityKeys("youtube", {
                    id: "y",
                    mappings: [mapping],
                }),
            }),
            song("tidal:t", {
                source: "tidal",
                keys: providerIdentityKeys("tidal", {
                    id: "t",
                    mappings: [mapping],
                }),
            }),
        ]);
        expect(idsOf(candidates)).toEqual(["tidal:t"]);
    });

    it("keeps live versions and remixes apart", () => {
        const { candidates, suppressedIds } = mergeRecordings([
            fromRow("studio", { recordingMbid: "m1", audioHash: "h1" }),
            fromRow("live", { recordingMbid: "m2", audioHash: "h2" }),
            fromRow("remix", {}),
        ]);
        expect(candidates).toHaveLength(3);
        expect(suppressedIds).toEqual([]);
    });

    it("treats a recording as familiar when any copy is", () => {
        const { candidates } = mergeRecordings([
            fromRow("local", { audioHash: "h" }),
            fromRow(
                "peer",
                { audioHash: "h" },
                { source: "peer", lane: "familiar" },
            ),
        ]);
        expect(candidates[0]).toMatchObject({ id: "local", lane: "familiar" });
    });

    it("does not count one track from two lanes as a copy", () => {
        const { candidates, suppressedIds } = mergeRecordings([
            fromRow("a", {}),
            fromRow("a", {}, { lane: "familiar" }),
        ]);
        expect(candidates).toHaveLength(1);
        expect(suppressedIds).toEqual([]);
    });
});

it("drops a recording when any of its copies is disliked", () => {
    const { allowed, disliked } = splitDisliked(
        [fromRow("copy", { recordingMbid: "m" }), fromRow("other", {})],
        new Set(["mbid:m"]),
    );
    expect(idsOf(allowed)).toEqual(["other"]);
    expect(idsOf(disliked)).toEqual(["copy"]);
});

describe("stored energy", () => {
    const analysis = {
        energy: 0.4,
        arousal: 0.7,
        bpm: 180,
        moodAggressive: 1,
        moodParty: 1,
        moodRelaxed: 0,
        moodAcoustic: 0,
        analysisMode: "standard",
        analysisVersion: "1",
    };

    it("uses the reliable enhanced analysis, then arousal, then energy", () => {
        expect(
            resolveStationEnergy({
                ...analysis,
                analysisMode: "enhanced",
                analysisVersion: "2.1b6-enhanced-v3",
            }),
        ).toBeCloseTo(0.85);
        expect(resolveStationEnergy(analysis)).toBe(0.7);
        expect(resolveStationEnergy({ ...analysis, arousal: null })).toBe(0.4);
    });

    it("reports a missing analysis as missing", () => {
        expect(
            resolveStationEnergy({ ...analysis, arousal: null, energy: null }),
        ).toBeNull();
    });
});
