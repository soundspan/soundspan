import assert from "node:assert/strict";
import test from "node:test";
import { WithStation } from "../../lib/api/station.ts";

let reply: unknown;
class Base {
    async request() {
        return reply;
    }
}
const StationApi = WithStation(Base as never) as unknown as new () => {
    getStationSettings(): Promise<unknown>;
    getNextStationTracks(request: object): Promise<{
        tracks: { id: string }[];
        exhausted: boolean;
        sources: string | null;
    }>;
};
const client = new StationApi();
const song = {
    id: "a",
    title: "A",
    duration: 1,
    artist: { name: "A" },
    album: { title: "A" },
};

test("accepts valid settings and rejects anything else", async () => {
    const settings = { familiarity: 0, energy: null, sources: "ALL" };
    reply = { ...settings, extra: true };
    assert.deepEqual(await client.getStationSettings(), settings);
    for (const invalid of [
        null,
        { ...settings, familiarity: 101 },
        { ...settings, energy: "high" },
        { ...settings, sources: "PEERS" },
    ]) {
        reply = invalid;
        await assert.rejects(client.getStationSettings());
    }
});

test("keeps only playable songs of a batch", async () => {
    reply = { tracks: [song, { id: "broken" }], exhausted: false };
    const batch = await client.getNextStationTracks({});
    assert.deepEqual(
        batch.tracks.map((track) => track.id),
        ["a"],
    );
    assert.equal(batch.exhausted, false);
    assert.equal(batch.sources, null);
    reply = { tracks: [], exhausted: true, sources: "ALL" };
    assert.equal((await client.getNextStationTracks({})).sources, "ALL");
    reply = { error: "old server" };
    await assert.rejects(client.getNextStationTracks({}));
});
