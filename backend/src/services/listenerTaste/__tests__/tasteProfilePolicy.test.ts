import {
    artistKey,
    buildTasteProfile,
    DISLIKE_WEIGHT,
    LIKE_WEIGHT,
    PLAY_WEIGHT,
    type SeedOrigin,
} from "../tasteProfilePolicy";

const played = (name: string, count = 1) =>
    Array.from({ length: count }, () => ({
        name,
        weight: PLAY_WEIGHT,
        origin: "played" as SeedOrigin,
    }));
const liked = (name: string) => ({
    name,
    weight: LIKE_WEIGHT,
    origin: "liked" as SeedOrigin,
});
const disliked = (name: string) => ({ name, weight: DISLIKE_WEIGHT });
const seedNames = (...signals: Parameters<typeof buildTasteProfile>[0]) =>
    buildTasteProfile(signals).seeds.map(({ name }) => name);

describe("artistKey", () => {
    it("joins spellings of one artist", () => {
        expect(artistKey(" Björk ")).toBe(artistKey("bjork"));
        expect(artistKey("Of Mice & Men")).toBe(artistKey("Of Mice and Men"));
    });

    it.each(["Various Artists", "VA", "Unknown Artist", "Unknown", "  "])(
        "rejects the placeholder %p",
        (name) => expect(artistKey(name)).toBeNull(),
    );
});

describe("buildTasteProfile", () => {
    it("adds evidence for one artist across sources and spellings", () => {
        const { seeds } = buildTasteProfile([
            ...played("AIR", 2),
            { ...liked("Air"), artistId: "air" },
            ...played("Moby", 4),
        ]);
        expect(seeds).toEqual([
            {
                key: "air",
                name: "AIR",
                artistId: "air",
                weight: 2 * PLAY_WEIGHT + LIKE_WEIGHT,
                origin: "played",
            },
            expect.objectContaining({ key: "moby", weight: 4 * PLAY_WEIGHT }),
        ]);
    });

    it("lets dislikes drop an artist that stays known", () => {
        const profile = buildTasteProfile([
            ...played("Loud", 2),
            disliked("Loud"),
            ...played("Fine", 5),
            disliked("Fine"),
        ]);
        expect(profile.seeds.map(({ name }) => name)).toEqual(["Fine"]);
        expect([...profile.knownKeys]).toEqual(["loud", "fine"]);
    });

    it("remembers real MusicBrainz ids of every known artist", () => {
        const mbid = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";
        const { seeds, knownMbids } = buildTasteProfile([
            { ...disliked("Prince"), mbid },
            { ...disliked("Untagged"), mbid: "temp-1" },
            { ...disliked("Various Artists"), mbid: mbid.replace("0", "1") },
        ]);
        expect(seeds).toEqual([]);
        expect([...knownMbids]).toEqual([mbid]);
    });

    it("avoids disliked artists by name and MusicBrainz id", () => {
        const loud = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";
        const fine = loud.replace("0", "1");
        const { avoidedKeys, avoidedMbids } = buildTasteProfile([
            { ...disliked("Loud"), mbid: loud.toUpperCase() },
            { ...disliked("Fine"), mbid: fine },
            ...played("Fine", 5),
            { ...disliked("Untagged"), mbid: "temp-1" },
            // A guest that the listener merely heard is not avoided.
            { name: "Guest", weight: 0 },
        ]);
        expect([...avoidedKeys]).toEqual(["loud", "untagged"]);
        expect([...avoidedMbids]).toEqual([loud]);
        const encoded = Buffer.from(loud).toString("base64url");
        const ofPeer = buildTasteProfile([
            { ...disliked("Loud"), mbid: `federation:peer:${encoded}` },
        ]);
        expect([...ofPeer.avoidedMbids]).toEqual([loud]);
    });

    it("never starts from an artist that was only disliked", () => {
        expect(seedNames(disliked("Loud"))).toEqual([]);
    });

    it("orders equal artists the same way every time", () => {
        expect(seedNames(...played("B"), ...played("A"))).toEqual(["A", "B"]);
    });
});
