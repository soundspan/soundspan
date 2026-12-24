const mockFindLibraryPresence = jest.fn();
const mockFindUpgradeTarget = jest.fn();
jest.mock("../libraryPresence", () => ({
    findLibraryPresence: mockFindLibraryPresence,
}));
jest.mock("../../../config", () => ({ config: { music: { musicPath: "/" } } }));
jest.mock("../../songUpgrade/upgradeEligibility", () => ({
    ...jest.requireActual("../../songUpgrade/upgradeEligibility"),
    findUpgradeTarget: mockFindUpgradeTarget,
}));

import {
    checkTidalSong,
    checkYoutubePresence,
    type SaveSettings,
} from "../libraryDecision";
import type { ProviderSong } from "../libraryPresence";

const song: ProviderSong = {
    title: "Fake Empire",
    artist: "The National",
    album: "Boxer",
    duration: 205,
    isrc: null,
    row: null,
};
const lossless = {
    upgradeYoutubeSongs: true,
    tidalQuality: "LOSSLESS",
} as SaveSettings;
const present = { kind: "present" };
const target = { replacesTrackId: "track-1" };

beforeEach(() => {
    jest.resetAllMocks();
    mockFindLibraryPresence.mockResolvedValue(present);
    mockFindUpgradeTarget.mockResolvedValue(target);
});

describe("a TIDAL song", () => {
    it("is downloaded when the library does not have it", async () => {
        mockFindLibraryPresence.mockResolvedValue({ kind: "absent" });
        await expect(checkTidalSong(song, lossless)).resolves.toEqual({
            song,
            upgrade: null,
        });
        expect(mockFindUpgradeTarget).not.toHaveBeenCalled();
    });

    it("upgrades the copy that qualifies", async () => {
        await expect(checkTidalSong(song, lossless)).resolves.toEqual({
            song,
            upgrade: target,
        });
        expect(mockFindUpgradeTarget).toHaveBeenCalledWith(song, present);
    });

    it("leaves a copy that does not qualify", async () => {
        mockFindUpgradeTarget.mockResolvedValue(null);
        await expect(checkTidalSong(song, lossless)).resolves.toEqual({
            outcome: "in_library",
        });
    });

    it.each([
        ["without settings", null],
        [
            "while upgrades are off",
            { ...lossless, upgradeYoutubeSongs: false } as SaveSettings,
        ],
    ])("never upgrades %s", async (_case, settings) => {
        await expect(checkTidalSong(song, settings)).resolves.toEqual({
            outcome: "in_library",
        });
        expect(mockFindUpgradeTarget).not.toHaveBeenCalled();
    });
});

describe("a YouTube Music song", () => {
    it("is downloaded when the library does not have it", async () => {
        mockFindLibraryPresence.mockResolvedValue({ kind: "absent" });
        await expect(checkYoutubePresence(song)).resolves.toEqual({
            song,
            upgrade: null,
        });
    });

    it("never replaces a copy", async () => {
        await expect(checkYoutubePresence(song)).resolves.toEqual({
            outcome: "in_library",
        });
        expect(mockFindUpgradeTarget).not.toHaveBeenCalled();
    });
});
