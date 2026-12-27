import type { Request, Response as ExpressResponse } from "express";

const mockGetSystemSettings = jest.fn();
jest.mock("../systemSettings", () => ({
    getSystemSettings: (...args: unknown[]) => mockGetSystemSettings(...args),
}));

const mockConfig: {
    secretsDbOnly: boolean;
    allowedOrigins: string[];
    nodeEnv: string;
    audiobookshelf: { url: string; apiKey: string } | undefined;
} = {
    secretsDbOnly: false,
    allowedOrigins: [],
    nodeEnv: "test",
    audiobookshelf: undefined,
};
jest.mock("../../config", () => ({ config: mockConfig }));

jest.mock("../redis", () => ({ redisClient: {} }));

jest.mock("../logger", () => {
    const logger = {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn(),
    };
    logger.child.mockReturnValue(logger);
    return { logger };
});

import { sendAudiobookCover } from "../libraryCoverArt";

const COVER_PATH = "items/book-1/cover";
const DEFAULT_URL = "http://localhost:13378";
const SAVED_URL = "https://saved-abs.example/";
const ENV_URL = "https://env-abs.example/";

const ENV_CREDENTIALS = { url: ENV_URL, apiKey: "env-key" };
const ENV_COVER = "https://env-abs.example/api/items/book-1/cover";
const SAVED_COVER = "https://saved-abs.example/api/items/book-1/cover";

function createRes() {
    const res = {
        statusCode: 200,
        body: undefined as unknown,
        setHeader: jest.fn(),
        status(code: number) {
            res.statusCode = code;
            return res;
        },
        json(body: unknown) {
            res.body = body;
            return res;
        },
        send(body: unknown) {
            res.body = body;
            return res;
        },
    };
    return res;
}

async function requestCover() {
    const res = createRes();
    await sendAudiobookCover(
        { headers: {} } as Request,
        res as unknown as ExpressResponse,
        COVER_PATH,
    );
    return res;
}

describe("audiobook cover credentials", () => {
    let fetchSpy: jest.SpyInstance;

    beforeEach(() => {
        mockGetSystemSettings.mockReset();
        mockConfig.secretsDbOnly = false;
        mockConfig.audiobookshelf = undefined;
        fetchSpy = jest
            .spyOn(global, "fetch")
            .mockImplementation(
                async () => new Response("cover", { status: 200 }),
            );
    });

    afterEach(() => {
        fetchSpy.mockRestore();
    });

    function expectCoverRequest(url: string, apiKey: string) {
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy).toHaveBeenCalledWith(
            url,
            expect.objectContaining({
                headers: expect.objectContaining({
                    Authorization: `Bearer ${apiKey}`,
                }),
            }),
        );
    }

    it("prefers a complete saved pair over the environment", async () => {
        mockConfig.audiobookshelf = ENV_CREDENTIALS;
        mockGetSystemSettings.mockResolvedValue({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: SAVED_URL,
            audiobookshelfApiKey: "saved-key",
        });

        const res = await requestCover();

        expect(res.statusCode).toBe(200);
        expectCoverRequest(SAVED_COVER, "saved-key");
    });

    it("keeps a saved key on the default server URL", async () => {
        mockConfig.audiobookshelf = ENV_CREDENTIALS;
        mockGetSystemSettings.mockResolvedValue({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: DEFAULT_URL,
            audiobookshelfApiKey: "saved-key",
        });

        await requestCover();

        expectCoverRequest(
            `${DEFAULT_URL}/api/items/book-1/cover`,
            "saved-key",
        );
    });

    it.each([
        ["no settings row", null],
        [
            "the default saved URL without a key",
            { audiobookshelfUrl: DEFAULT_URL, audiobookshelfApiKey: null },
        ],
        [
            "another saved URL without a key",
            { audiobookshelfUrl: SAVED_URL, audiobookshelfApiKey: null },
        ],
        [
            "a saved key without a URL",
            { audiobookshelfUrl: null, audiobookshelfApiKey: "saved-key" },
        ],
    ])("uses the environment pair with %s", async (_name, saved) => {
        mockConfig.audiobookshelf = ENV_CREDENTIALS;
        mockGetSystemSettings.mockResolvedValue(
            saved && { audiobookshelfEnabled: true, ...saved },
        );

        const res = await requestCover();

        expect(res.statusCode).toBe(200);
        expectCoverRequest(ENV_COVER, "env-key");
    });

    it("sends a valid header for a saved key with a line break", async () => {
        mockGetSystemSettings.mockResolvedValue({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: SAVED_URL,
            audiobookshelfApiKey: "saved\n-key",
        });

        const res = await requestCover();

        expect(res.statusCode).toBe(200);
        expectCoverRequest(SAVED_COVER, "saved-key");
        const [, init] = fetchSpy.mock.calls[0];
        expect(() => new Headers(init.headers)).not.toThrow();
    });

    it("uses the environment pair when the settings are unreadable", async () => {
        mockConfig.audiobookshelf = ENV_CREDENTIALS;
        mockGetSystemSettings.mockRejectedValue(new Error("settings down"));

        await requestCover();

        expectCoverRequest(ENV_COVER, "env-key");
    });

    it.each([
        {
            name: "Audiobookshelf is disabled with a saved pair",
            settings: {
                audiobookshelfEnabled: false,
                audiobookshelfUrl: SAVED_URL,
                audiobookshelfApiKey: "saved-key",
            },
            env: undefined,
            secretsDbOnly: false,
        },
        {
            name: "Audiobookshelf is disabled with an environment pair",
            settings: {
                audiobookshelfEnabled: false,
                audiobookshelfUrl: DEFAULT_URL,
                audiobookshelfApiKey: null,
            },
            env: ENV_CREDENTIALS,
            secretsDbOnly: false,
        },
        {
            name: "neither source has a complete pair",
            settings: {
                audiobookshelfEnabled: true,
                audiobookshelfUrl: DEFAULT_URL,
                audiobookshelfApiKey: null,
            },
            env: undefined,
            secretsDbOnly: false,
        },
        {
            name: "only database secrets are allowed and no key is saved",
            settings: {
                audiobookshelfEnabled: true,
                audiobookshelfUrl: DEFAULT_URL,
                audiobookshelfApiKey: null,
            },
            env: ENV_CREDENTIALS,
            secretsDbOnly: true,
        },
    ])(
        "answers 404 without a request when $name",
        async ({ settings, env, secretsDbOnly }) => {
            mockConfig.audiobookshelf = env;
            mockConfig.secretsDbOnly = secretsDbOnly;
            mockGetSystemSettings.mockResolvedValue(settings);

            const res = await requestCover();

            expect(res.statusCode).toBe(404);
            expect(res.body).toEqual({
                error: "Audiobook cover art not found",
            });
            expect(fetchSpy).not.toHaveBeenCalled();
        },
    );
});
