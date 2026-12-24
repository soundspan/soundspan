import {
    canSavePlays,
    isSavingRequested,
    type PriorSave,
    priorSaveOutcome,
    type SavePlaysSettings,
} from "../savePolicy";

const HOUR = 3_600_000;
const now = new Date("2030-01-10T12:00:00Z");
const connected: SavePlaysSettings = {
    saveTidalPlays: true,
    saveYoutubePlays: true,
    tidalEnabled: true,
    tidalAccessToken: "test-access",
    tidalRefreshToken: "test-refresh",
    ytMusicEnabled: true,
};

describe("whether plays of a provider are saved", () => {
    it.each(["tidal", "youtube"] as const)(
        "saves %s plays once an admin asks for it and it is connected",
        (provider) => {
            expect(canSavePlays(provider, connected)).toBe(true);
        },
    );

    it.each<["tidal" | "youtube", SavePlaysSettings]>([
        ["tidal", { saveTidalPlays: false }],
        ["tidal", { tidalEnabled: false }],
        ["tidal", { tidalAccessToken: null }],
        ["tidal", { tidalRefreshToken: null }],
        ["youtube", { saveYoutubePlays: false }],
        ["youtube", { ytMusicEnabled: false }],
    ])("does not save %s plays with %j", (provider, change) => {
        expect(canSavePlays(provider, { ...connected, ...change })).toBe(false);
    });

    it("saves nothing without settings", () => {
        expect(canSavePlays("tidal", null)).toBe(false);
        expect(canSavePlays("youtube", null)).toBe(false);
    });

    it("keeps an admin's wish apart from the other provider and the connection", () => {
        const settings = { saveTidalPlays: true, tidalEnabled: false };
        expect(isSavingRequested("tidal", settings)).toBe(true);
        expect(isSavingRequested("youtube", settings)).toBe(false);
    });
});

describe("what earlier automatic requests decide", () => {
    const request = (
        status: PriorSave["status"],
        { age = 0, cooldown }: { age?: number; cooldown?: number } = {},
    ): PriorSave => ({
        status,
        updatedAt: new Date(now.getTime() - age),
        cooldownUntil:
            cooldown === undefined ? null : new Date(now.getTime() + cooldown),
    });

    it.each<[string, PriorSave[], string | null]>([
        ["no request", [], null],
        ["an approved request", [request("approved")], "already_saved"],
        ["a fulfilled request", [request("fulfilled")], "already_saved"],
        [
            "a failure 23 hours ago",
            [request("failed", { age: 23 * HOUR })],
            "recently_failed",
        ],
        [
            "a failure 24 hours ago",
            [request("failed", { age: 24 * HOUR })],
            null,
        ],
        [
            "a denial that still cools down",
            [request("denied", { cooldown: 1 })],
            "declined",
        ],
        [
            "a denial whose cooldown just ended",
            [request("denied", { cooldown: 0 })],
            null,
        ],
        ["a denial without a cooldown", [request("denied")], null],
        [
            "a success among failures and denials",
            [
                request("denied", { cooldown: HOUR }),
                request("failed"),
                request("fulfilled"),
            ],
            "already_saved",
        ],
    ])("after %s", (_case, requests, outcome) => {
        expect(priorSaveOutcome(requests, now, true)).toBe(outcome);
    });

    it("ends stored cooldowns when cooldowns are turned off", () => {
        const requests = [request("denied", { cooldown: HOUR })];
        expect(priorSaveOutcome(requests, now, false)).toBeNull();
    });
});
