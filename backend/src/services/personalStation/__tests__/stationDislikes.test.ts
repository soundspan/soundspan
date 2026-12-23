jest.mock("../../../utils/db", () => ({ prisma: {} }));

import { withoutDisliked } from "../stationDislikes";
import { song } from "./stationFixtures";

const keep = async (
    candidates: ReturnType<typeof song>[],
    signals: Record<string, number>,
) => {
    const asked: string[] = [];
    const kept = await withoutDisliked(
        "alice",
        candidates,
        async (_userId, trackIds) => {
            asked.push(...trackIds);
            return new Map(Object.entries(signals));
        },
    );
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

it("keeps liked and neutral songs", async () => {
    const { ids } = await keep([song("liked"), song("neutral")], { liked: 1 });
    expect(ids).toEqual(["liked", "neutral"]);
});
