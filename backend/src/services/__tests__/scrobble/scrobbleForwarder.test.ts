const findMany = jest.fn();
const add = jest.fn();
const warn = jest.fn();

jest.mock("../../../utils/db", () => ({
    prisma: { scrobbleConnection: { findMany } },
}));
jest.mock("../../../workers/queues", () => ({
    scrobbleQueue: { add },
}));
jest.mock("../../../utils/logger", () => ({
    logger: {
        child: () => ({
            warn: (...args: unknown[]) => warn(...args),
        }),
    },
}));

import {
    forwardScrobble,
    forwardScrobbleIsolated,
} from "../../scrobbleForwarder";

const event = {
    userId: "user-1",
    mediaType: "music" as const,
    kind: "scrobble" as const,
    listenedAt: new Date(1_700_000_000_000),
    track: {
        artist: "Artist",
        title: "Track",
        album: "Album",
        durationSeconds: 240,
    },
};

const privateFailure = () =>
    Object.assign(new Error("user-1 played Track"), { code: "ECONNREFUSED" });

describe("forwardScrobble", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        add.mockResolvedValue({ id: "job-1" });
    });

    it.each([
        [[{ service: "lastfm" }, { service: "listenbrainz" }], 2],
        [[{ service: "listenbrainz" }], 1],
        [[], 0],
    ])("fans out enabled services %#", async (connections, expected) => {
        findMany.mockResolvedValue(connections);

        await forwardScrobble(event);

        expect(add).toHaveBeenCalledTimes(expected);
        expect(findMany).toHaveBeenCalledWith({
            where: {
                userId: "user-1",
                enabled: true,
                encryptedCredential: { not: null },
                service: { in: ["lastfm", "listenbrainz"] },
            },
            select: { service: true },
            take: 2,
            orderBy: { service: "asc" },
        });
        if (expected > 0) {
            expect(add).toHaveBeenCalledWith(
                "submit",
                expect.objectContaining({
                    userId: "user-1",
                    listenedAtSeconds: 1_700_000_000,
                }),
                {},
            );
        }
    });

    it("gives a recorded play stable job ids and only scrobbles retries", async () => {
        findMany.mockResolvedValue([
            { service: "lastfm" },
            { service: "listenbrainz" },
        ]);

        await forwardScrobble({ ...event, playId: "play-1" });
        await forwardScrobble({ ...event, playId: "play-1" });
        await forwardScrobble({
            ...event,
            kind: "now_playing",
            playId: "play-1",
        });

        expect(add.mock.calls.map(([, , options]) => options.attempts)).toEqual(
            [undefined, undefined, undefined, undefined, 1, 1],
        );
        expect(add.mock.calls.map(([, data]) => data.startedAtMs)).toEqual([
            ...Array(4).fill(undefined),
            ...Array(2).fill(event.listenedAt.getTime()),
        ]);
        const jobIds = add.mock.calls.map(([, , options]) => options.jobId);
        expect(jobIds.slice(0, 2)).toEqual(jobIds.slice(2, 4));
        expect(new Set(jobIds).size).toBe(4);
    });

    it.each(["audiobook", "podcast"] as const)(
        "never enqueues %s playback",
        async (mediaType) => {
            await forwardScrobble({ ...event, mediaType });

            expect(findMany).not.toHaveBeenCalled();
            expect(add).not.toHaveBeenCalled();
        },
    );

    it("contains connection lookup failures outside play recording", async () => {
        findMany.mockRejectedValue(new Error("database unavailable"));

        expect(() => forwardScrobbleIsolated(event)).not.toThrow();
        await new Promise((resolve) => setImmediate(resolve));
    });

    it.each([
        ["a lookup", () => findMany.mockRejectedValue(privateFailure())],
        [
            "an enqueue",
            () => {
                findMany.mockResolvedValue([{ service: "lastfm" }]);
                add.mockRejectedValue(privateFailure());
            },
        ],
    ])("logs %s failure without user or track data", async (_case, fail) => {
        fail();

        forwardScrobbleIsolated(event);
        await new Promise((resolve) => setImmediate(resolve));

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][1]).toEqual({ reason: "ECONNREFUSED" });
    });
});
