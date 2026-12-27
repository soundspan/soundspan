const mockGetSystemSettings = jest.fn();
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: (...args: unknown[]) => mockGetSystemSettings(...args),
}));

const mockConfig: {
    secretsDbOnly: boolean;
    audiobookshelf: { url: string; apiKey: string } | undefined;
} = { secretsDbOnly: false, audiobookshelf: undefined };
jest.mock("../../config", () => ({ config: mockConfig }));

jest.mock("../../utils/logger", () => ({ logger: { debug: jest.fn() } }));

import { resolveAudiobookshelfCredentials } from "../audiobookshelfCredentials";

const SERVER_URL = "https://abs.example/";

function useKey(source: "database" | "environment", apiKey: string) {
    if (source === "environment") {
        mockConfig.audiobookshelf = { url: SERVER_URL, apiKey };
        mockGetSystemSettings.mockResolvedValue(null);
        return;
    }
    mockGetSystemSettings.mockResolvedValue({
        audiobookshelfEnabled: true,
        audiobookshelfUrl: SERVER_URL,
        audiobookshelfApiKey: apiKey,
    });
}

describe("Audiobookshelf API key format", () => {
    beforeEach(() => {
        mockGetSystemSettings.mockReset();
        mockConfig.audiobookshelf = undefined;
    });

    it.each([
        ["database", "a line feed", "first\nsecond"],
        ["database", "a Windows line break", "first\r\nsecond"],
        ["database", "a carriage return", "first\rsecond"],
        ["database", "a NUL", "first\0second"],
        ["database", "a typographic character", "first\u2026second"],
        ["database", "white space at the ends", " firstsecond\r\n"],
        ["environment", "a line feed", "first\nsecond"],
    ] as const)("cleans a %s key with %s", async (source, _name, apiKey) => {
        useKey(source, apiKey);

        const result = await resolveAudiobookshelfCredentials();

        expect(result).toEqual({
            ok: true,
            credentials: {
                baseUrl: "https://abs.example",
                apiKey: "firstsecond",
                source,
            },
        });
    });

    it("keeps every character that a header can carry", async () => {
        const apiKey = "aZ09 !~\t\u00e9._-";
        useKey("database", apiKey);

        await expect(resolveAudiobookshelfCredentials()).resolves.toMatchObject(
            { credentials: { apiKey } },
        );
    });
});
