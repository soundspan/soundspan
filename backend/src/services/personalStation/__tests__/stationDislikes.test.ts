jest.mock("../../../utils/db", () => ({ prisma: {} }));

import { withoutDisliked } from "../stationDislikes";
import { song } from "./stationFixtures";

const keep = async (
    candidates: ReturnType<typeof song>[],
    signals: Record<string, number>,
    rows = { tidalIds: [] as string[], youtubeIds: [] as string[] },
) => {
    const asked: string[] = [];
    const kept = await withoutDisliked("alice", candidates, {
        loadScores: async (_userId, trackIds) => {
            asked.push(...trackIds);
            return new Map(Object.entries(signals));
        },
        findProviderRows: async () => rows,
    });
    return { asked, ids: kept.map(({ id }) => id) };
};

it("drops a song whose removed copy is disliked", async () => {
    const copies = song("here", { keys: ["track:here", "track:gone"] });
    const { asked, ids } = await keep([copies, song("other")], { gone: -1 });
    expect(asked).toEqual(["here", "gone", "other"]);
    expect(ids).toEqual(["other"]);
});

it("drops a provider song that is mapped to a disliked track", async () => {
    const tidal = song("tidal:1", { keys: ["tidal:row", "track:gone"] });
    expect((await keep([tidal], { gone: -1 })).ids).toEqual([]);
});

it("drops a song whose TIDAL or YouTube Music copy is disliked", async () => {
    const songs = [
        song("library", { keys: ["track:library", "tidal:row"] }),
        song("yt:video", { keys: ["youtube:row"] }),
        song("other", { keys: ["track:other", "tidal:other"] }),
    ];
    const rows = { tidalIds: ["row"], youtubeIds: ["row"] };
    expect((await keep(songs, {}, rows)).ids).toEqual(["other"]);
});

it("keeps liked and neutral songs", async () => {
    const { ids } = await keep([song("liked"), song("neutral")], { liked: 1 });
    expect(ids).toEqual(["liked", "neutral"]);
});
