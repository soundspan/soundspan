import express, { type NextFunction } from "express";
import request from "supertest";

jest.mock("../../middleware/subsonicAuth", () => ({
    requireSubsonicAuth: (
        req: express.Request,
        _res: express.Response,
        next: NextFunction,
    ) => {
        const id = req.get("x-listener") ?? "listener";
        req.user = { id, username: id, role: "user" };
        next();
    },
    subsonicRateLimiter: (
        _req: express.Request,
        _res: express.Response,
        next: NextFunction,
    ) => next(),
}));
jest.mock("../../workers/queues", () => ({ scanQueue: {} }));
jest.mock("../../services/audioStreaming", () => ({}));
jest.mock("../../config", () => ({
    config: { music: { musicPath: "/music", transcodeCachePath: "/cache" } },
}));

const mockShows = jest.fn();
const mockEpisodes = jest.fn();
jest.mock("../../utils/db", () => ({
    prisma: {
        podcast: { findMany: mockShows },
        podcastEpisode: { findMany: mockEpisodes },
    },
}));

import router from "../subsonic";

const app = express();
app.use("/rest", router);

const show = {
    id: "show",
    title: "A Show",
    author: "Host",
    description: "<p>Talk &amp; more</p>",
    feedUrl: "https://feed.invalid/rss",
    imageUrl: "https://feed.invalid/show.jpg",
    localCoverPath: null,
};
const episode = {
    id: "ep",
    title: 'One "two" <three>',
    description: `<b>${"x".repeat(1_200)}</b>`,
    duration: 1_800,
    publishedAt: new Date("2025-06-01T08:00:00.000Z"),
    createdAt: new Date("2025-06-02T09:00:00.000Z"),
    fileSize: 1_234,
    mimeType: "audio/x-m4a; codecs=mp4a",
    imageUrl: null,
    localCoverPath: null,
    progress: [{ currentTime: 12.5, isFinished: false }],
};
const episodeElement = {
    id: "pe-ep",
    streamId: "pe-ep",
    channelId: "pc-show",
    parent: "pc-show",
    isDir: false,
    isVideo: false,
    type: "podcast",
    status: "completed",
    title: 'One "two" <three>',
    album: "A Show",
    artist: "Host",
    coverArt: "pc-show",
    description: "x".repeat(1_000),
    publishDate: "2025-06-01T08:00:00.000Z",
    created: "2025-06-02T09:00:00.000Z",
    year: 2025,
    duration: 1_800,
    size: 1_234,
    contentType: "audio/x-m4a",
    suffix: "m4a",
    bookmarkPosition: 12_500,
};

async function getJson(path: string, query: Record<string, string> = {}) {
    const response = await request(app)
        .get(`/rest/${path}`)
        .query({ f: "json", ...query })
        .expect(200);
    return response.body["subsonic-response"];
}

beforeEach(() => {
    mockShows.mockResolvedValue([{ ...show, episodes: [episode] }]);
    mockEpisodes.mockResolvedValue([{ ...episode, podcast: show }]);
});

describe("getPodcasts", () => {
    it("returns complete channel and episode elements", async () => {
        const body = await getJson("getPodcasts.view");
        expect(body.podcasts).toEqual({
            channel: [
                {
                    id: "pc-show",
                    url: "https://feed.invalid/rss",
                    title: "A Show",
                    description: "Talk & more",
                    coverArt: "pc-show",
                    originalImageUrl: "https://feed.invalid/show.jpg",
                    status: "completed",
                    episode: [episodeElement],
                },
            ],
        });
    });

    it("writes the same elements as escaped XML", async () => {
        const { text } = await request(app).get("/rest/getPodcasts");
        expect(text).toContain('<podcasts><channel id="pc-show"');
        expect(text).toMatch(/<episode id="pe-ep"[^>]* streamId="pe-ep"/);
        expect(text).toContain('title="One &quot;two&quot; &lt;three&gt;"');
        expect(text).toContain('status="completed"');
        expect(text).toContain('bookmarkPosition="12500"');
    });

    it("omits every unknown value", async () => {
        mockShows.mockResolvedValue([
            {
                ...show,
                author: null,
                description: null,
                imageUrl: null,
                episodes: [
                    {
                        ...episode,
                        description: null,
                        duration: 0,
                        fileSize: null,
                        mimeType: null,
                        progress: [],
                    },
                ],
            },
        ]);
        const [channel] = (await getJson("getPodcasts")).podcasts.channel;
        expect(Object.keys(channel).sort()).toEqual([
            "episode",
            "id",
            "status",
            "title",
            "url",
        ]);
        const [item] = channel.episode;
        for (const key of [
            "bookmarkPosition",
            "coverArt",
            "description",
            "duration",
            "size",
        ])
            expect(item).not.toHaveProperty(key);
        expect(item).toMatchObject({
            artist: "A Show",
            contentType: "audio/mpeg",
            suffix: "mp3",
        });
    });

    it.each([
        ["finished", { currentTime: 1_800, isFinished: true }],
        ["at the start", { currentTime: 0, isFinished: false }],
    ])("has no bookmark on an episode that is %s", async (_label, progress) => {
        mockShows.mockResolvedValue([
            { ...show, episodes: [{ ...episode, progress: [progress] }] },
        ]);
        const [channel] = (await getJson("getPodcasts")).podcasts.channel;
        expect(channel.episode[0]).not.toHaveProperty("bookmarkPosition");
    });

    it.each([
        [{ imageUrl: "https://feed.invalid/ep.jpg" }, "pe-ep"],
        [{ localCoverPath: "/covers/episode_ep.jpg" }, "pe-ep"],
        [{ imageUrl: show.imageUrl }, "pc-show"],
    ])("names the art source for %j", async (art, coverArt) => {
        mockEpisodes.mockResolvedValue([{ ...episode, ...art, podcast: show }]);
        const body = await getJson("getNewestPodcasts");
        expect(body.newestPodcasts.episode[0].coverArt).toBe(coverArt);
    });

    it("lists only this listener's shows and caps their episodes", async () => {
        await getJson("getPodcasts");
        const query = mockShows.mock.calls[0][0];
        expect(query.where).toEqual({
            subscriptions: { some: { userId: "listener" } },
        });
        expect(query.orderBy[0]).toEqual({ title: "asc" });
        expect(query.select.episodes).toMatchObject({
            take: 500,
            orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
            select: { progress: { where: { userId: "listener" } } },
        });
    });

    it("keeps two subscribers of one show apart", async () => {
        const saved = [
            { userId: "listener", currentTime: 12.5, isFinished: false },
            { userId: "other", currentTime: 99, isFinished: false },
        ];
        mockShows.mockImplementation(async ({ select }) => {
            const { userId } = select.episodes.select.progress.where;
            const progress = saved.filter((row) => row.userId === userId);
            return [{ ...show, episodes: [{ ...episode, progress }] }];
        });
        for (const { userId, currentTime } of saved) {
            const response = await request(app)
                .get("/rest/getPodcasts")
                .set("x-listener", userId)
                .query({ f: "json" });
            const [channel] =
                response.body["subsonic-response"].podcasts.channel;
            expect(channel.episode[0].bookmarkPosition).toBe(
                currentTime * 1000,
            );
        }
    });

    it.each(["pc-show", "show"])(
        "returns every episode of the show %s",
        async (id) => {
            await getJson("getPodcasts", { id });
            const query = mockShows.mock.calls[0][0];
            expect(query.where).toEqual({
                subscriptions: { some: { userId: "listener" } },
                id: "show",
            });
            expect(query.select.episodes.take).toBeUndefined();
        },
    );

    it("leaves episodes out on request", async () => {
        const body = await getJson("getPodcasts", { includeEpisodes: "false" });
        expect(mockShows.mock.calls[0][0].select).not.toHaveProperty(
            "episodes",
        );
        expect(body.podcasts.channel[0]).not.toHaveProperty("episode");
    });

    it.each(["pc-other", "pe-show", "pc-", ""])(
        "answers not found for the show ID %j",
        async (id) => {
            mockShows.mockResolvedValue([]);
            const body = await getJson("getPodcasts", { id });
            expect(body).toMatchObject({
                status: "failed",
                error: { code: 70, message: "Podcast not found" },
            });
        },
    );

    it("succeeds without subscriptions", async () => {
        mockShows.mockResolvedValue([]);
        expect(await getJson("getPodcasts")).toMatchObject({
            status: "ok",
            podcasts: { channel: [] },
        });
        const { text } = await request(app).get("/rest/getPodcasts");
        expect(text).toContain('status="ok"');
        expect(text).toContain("<podcasts/>");
    });

    it("reports a failed read without its details", async () => {
        mockShows.mockRejectedValue(new Error("secret host"));
        expect((await getJson("getPodcasts")).error).toEqual({
            code: 0,
            message: "Failed to fetch podcasts",
        });
    });
});

describe("getNewestPodcasts", () => {
    it("returns the newest episodes from subscriptions", async () => {
        const body = await getJson("getNewestPodcasts");
        expect(body.newestPodcasts).toEqual({ episode: [episodeElement] });
        expect(mockEpisodes.mock.calls[0][0]).toMatchObject({
            where: {
                podcast: { subscriptions: { some: { userId: "listener" } } },
            },
            orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
            take: 20,
        });
    });

    it.each([
        ["5", 5],
        ["0", 1],
        ["-3", 1],
        ["9999", 500],
        ["many", 20],
    ])("bounds count %s to %i", async (count, take) => {
        await getJson("getNewestPodcasts", { count });
        expect(mockEpisodes.mock.calls[0][0].take).toBe(take);
    });

    it("succeeds without subscriptions", async () => {
        mockEpisodes.mockResolvedValue([]);
        expect(await getJson("getNewestPodcasts")).toMatchObject({
            status: "ok",
            newestPodcasts: { episode: [] },
        });
    });

    it("reports a failed read without its details", async () => {
        mockEpisodes.mockRejectedValue(new Error("secret host"));
        expect((await getJson("getNewestPodcasts")).error).toEqual({
            code: 0,
            message: "Failed to fetch newest podcasts",
        });
    });
});
