const mockAdd = jest.fn();
const mockSettings = jest.fn();
const mockWarn = jest.fn();
const mockConfig = { features: { requests: true } };
jest.mock("../../../workers/queues", () => ({
    songDownloadQueue: { add: mockAdd },
}));
jest.mock("../../../utils/systemSettings", () => ({
    getSystemSettings: mockSettings,
}));
jest.mock("../../../config", () => ({ config: mockConfig }));
jest.mock("../../../utils/logger", () => ({
    logger: { child: () => ({ warn: mockWarn }) },
}));

import { saveFinishedPlayIsolated } from "../songSaveTrigger";

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const tidalPlay = { id: "play-1", source: "TIDAL" } as const;

beforeEach(() => {
    jest.resetAllMocks();
    mockConfig.features.requests = true;
    mockAdd.mockResolvedValue({});
    mockSettings.mockResolvedValue({
        saveTidalPlays: true,
        saveYoutubePlays: false,
    });
});

describe("saveFinishedPlayIsolated", () => {
    it("queues one decision per play and names only the play", async () => {
        saveFinishedPlayIsolated(tidalPlay);
        await settle();
        expect(mockAdd).toHaveBeenCalledWith(
            "song-save",
            { playId: "play-1", provider: "tidal" },
            { jobId: "songsave:play-1", removeOnComplete: true },
        );
    });

    it.each([
        ["a library play", { id: "play-1", source: "LIBRARY" }],
        [
            "a provider that is turned off",
            { id: "play-1", source: "YOUTUBE_MUSIC" },
        ],
    ] as const)("ignores %s", async (_case, play) => {
        saveFinishedPlayIsolated(play);
        await settle();
        expect(mockAdd).not.toHaveBeenCalled();
    });

    it("does nothing while requests are disabled", async () => {
        mockConfig.features.requests = false;
        saveFinishedPlayIsolated(tidalPlay);
        await settle();
        expect(mockSettings).not.toHaveBeenCalled();
        expect(mockAdd).not.toHaveBeenCalled();
    });

    it.each([mockSettings, mockAdd])(
        "keeps a failure away from the listener's request %#",
        async (step) => {
            step.mockRejectedValueOnce(new Error("secret song title"));
            expect(() => saveFinishedPlayIsolated(tidalPlay)).not.toThrow();
            await settle();
            expect(mockWarn).toHaveBeenCalledTimes(1);
            expect(JSON.stringify(mockWarn.mock.calls)).not.toMatch(
                /secret|play-1/,
            );
        },
    );
});
