import { parsePlayId, parsePlayRequest } from "../playRequest";

const now = new Date("2026-03-10T12:00:00.000Z");
const playId = "0b5f0f3e-6a43-4b7e-9d0a-2f1f6f6f0a11";
const local = { trackId: "track-1" };

function offset(ms: number): string {
    return new Date(now.getTime() + ms).toISOString();
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function issuePaths(body: unknown): unknown[] {
    const result = parsePlayRequest(body, now);
    return result.ok ? [] : result.issues.map((issue) => issue.path[0]);
}

describe("parsePlayRequest", () => {
    it("keeps requests without a playId anonymous", () => {
        expect(parsePlayRequest(local, now)).toEqual({
            ok: true,
            value: {
                track: { source: "local", trackId: "track-1" },
                identity: null,
            },
        });
    });

    it("normalizes the identity of a tracked play", () => {
        const result = parsePlayRequest(
            { ...local, playId: playId.toUpperCase() },
            now,
        );

        expect(result).toMatchObject({
            ok: true,
            value: { identity: { playId, playedAt: null, completed: false } },
        });
    });

    it.each([
        ["an hour ago", -60 * MINUTE, -60 * MINUTE],
        ["exactly 30 days ago", -30 * DAY, -30 * DAY],
        ["slightly ahead, clamped to now", 2 * MINUTE, 0],
        ["exactly 5 minutes ahead, clamped to now", 5 * MINUTE, 0],
    ])("accepts playedAt %s", (_case, requested, stored) => {
        const result = parsePlayRequest(
            { ...local, playId, playedAt: offset(requested) },
            now,
        );

        expect(result).toMatchObject({
            ok: true,
            value: { identity: { playedAt: new Date(offset(stored)) } },
        });
    });

    it.each([
        ["playedAt over 5 minutes ahead", { playedAt: offset(5 * MINUTE + 1) }],
        ["playedAt over 30 days old", { playedAt: offset(-30 * DAY - 1) }],
        ["playedAt that is not ISO", { playedAt: "yesterday" }],
    ])("rejects %s", (_case, extra) => {
        expect(issuePaths({ ...local, playId, ...extra })).toEqual([
            "playedAt",
        ]);
    });

    it.each([
        ["playedAt", { playedAt: offset(0) }],
        ["completed", { completed: true }],
    ])("rejects %s without a playId", (field, extra) => {
        expect(issuePaths({ ...local, ...extra })).toEqual([field]);
    });

    it.each([
        ["a playId that is not a UUID", { ...local, playId: "1" }, "playId"],
        ["no track", { playId }, "trackId"],
        ["two tracks", { ...local, tidalTrackId: 7, playId }, "trackId"],
        ["a remote track without metadata", { tidalTrackId: 7 }, "title"],
    ])("rejects %s", (_case, body, path) => {
        expect(issuePaths(body)).toEqual([path]);
    });

    it.each([undefined, null, "text", []])("rejects body %p", (body) => {
        expect(parsePlayRequest(body, now).ok).toBe(false);
    });
});

describe("parsePlayId", () => {
    it("accepts UUIDs in any case and rejects everything else", () => {
        expect(parsePlayId(playId.toUpperCase())).toBe(playId);
        expect(parsePlayId("play-1")).toBeNull();
        expect(parsePlayId(undefined)).toBeNull();
    });
});
