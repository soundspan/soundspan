const mockClient = {
    get: jest.fn(),
    post: jest.fn(),
};

const mockAxiosCreate = jest.fn((_config?: unknown) => mockClient);
const mockGetSystemSettings = jest.fn();
const mockEncrypt = jest.fn((value: string) => `enc:${value}`);
const mockDecrypt = jest.fn((value: string) => `dec:${value}`);
const mockLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
};
mockLogger.child.mockReturnValue(mockLogger);

const mockPrisma = {
    systemSettings: {
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
    },
};

// tidal.ts now reads config.internalApiSecret; mock config so the real
// module (which process.exit(1)s on missing env) never loads under jest.
const mockConfig: {
    internalApiSecret?: string;
    tidal?: { sidecarUrl: string };
    settingsDecryptFailClosed?: boolean;
} = {
    tidal: { sidecarUrl: "http://127.0.0.1:8585" },
    settingsDecryptFailClosed: false,
};

jest.mock("../../config", () => ({ config: mockConfig }));

jest.mock("axios", () => ({
    __esModule: true,
    default: {
        create: (config: unknown) => mockAxiosCreate(config),
    },
}));

jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: mockGetSystemSettings,
}));

jest.mock("../../utils/db", () => ({
    prisma: mockPrisma,
}));

jest.mock("../../utils/encryption", () => ({
    encrypt: mockEncrypt,
    decrypt: mockDecrypt,
}));

jest.mock("../../utils/logger", () => ({
    logger: mockLogger,
}));

import { tidalService } from "../tidal";
import { OutdatedSidecarError } from "../download/outdatedSidecar";
import { TidalTrackRefusedError } from "../download/tidalTrackTransfer";

describe("tidalService", () => {
    const refreshReply = {
        data: {
            access_token: "new-access-token",
            user_id: "user-1",
            country_code: "US",
        },
    };
    const baseCreds = {
        source: {
            tidalAccessToken: "stored-access",
            tidalRefreshToken: "v2:stored-refresh",
            tidalUserId: "user-1",
            tidalCountryCode: "US",
        },
        accessToken: "access-token",
        refreshToken: "refresh-token",
        userId: "user-1",
        countryCode: "US",
        quality: "LOSSLESS",
        fileTemplate: "{album.artist}/{item.title}",
    };

    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        mockPrisma.systemSettings.updateMany
            .mockReset()
            .mockResolvedValue({ count: 1 });
        mockConfig.internalApiSecret = undefined;
        mockConfig.tidal = { sidecarUrl: "http://127.0.0.1:8585" };
        mockConfig.settingsDecryptFailClosed = false;
        mockEncrypt.mockImplementation((value: string) => `enc:${value}`);
        mockDecrypt.mockImplementation((value: string) => `dec:${value}`);
    });

    describe("internal-secret header (F31)", () => {
        it("attaches x-internal-secret to the sidecar client when configured", () => {
            mockConfig.internalApiSecret = "sek-123";
            jest.isolateModules(() => {
                require("../tidal");
            });
            expect(mockAxiosCreate).toHaveBeenCalledWith(
                expect.objectContaining({
                    headers: expect.objectContaining({
                        "x-internal-secret": "sek-123",
                    }),
                }),
            );
        });

        it("omits the header when no secret is configured (fail-closed at sidecar)", () => {
            mockConfig.internalApiSecret = undefined;
            jest.isolateModules(() => {
                require("../tidal");
            });
            expect(mockAxiosCreate).toHaveBeenCalledWith(
                expect.objectContaining({
                    headers: { "Content-Type": "application/json" },
                }),
            );
        });
    });

    describe("isSidecarHealthy", () => {
        it("returns true when sidecar health endpoint reports ok", async () => {
            mockClient.get.mockResolvedValueOnce({ data: { status: "ok" } });

            await expect(tidalService.isSidecarHealthy()).resolves.toBe(true);
            expect(mockClient.get).toHaveBeenCalledWith("/health", {
                timeout: 5000,
            });
        });

        it("returns false when sidecar health endpoint is non-ok or throws", async () => {
            mockClient.get.mockResolvedValueOnce({ data: { status: "down" } });
            await expect(tidalService.isSidecarHealthy()).resolves.toBe(false);

            mockClient.get.mockRejectedValueOnce(
                new Error("connection refused"),
            );
            await expect(tidalService.isSidecarHealthy()).resolves.toBe(false);
        });
    });

    describe("isEnabled and isAvailable", () => {
        it("returns enabled state based on system settings and safely falls back on errors", async () => {
            mockGetSystemSettings.mockResolvedValueOnce({
                tidalEnabled: true,
                tidalAccessToken: "a",
                tidalRefreshToken: "r",
            });
            await expect(tidalService.isEnabled()).resolves.toBe(true);

            mockGetSystemSettings.mockResolvedValueOnce({
                tidalEnabled: true,
                tidalAccessToken: "a",
                tidalRefreshToken: null,
            });
            await expect(tidalService.isEnabled()).resolves.toBe(false);

            mockGetSystemSettings.mockRejectedValueOnce(
                new Error("db unavailable"),
            );
            await expect(tidalService.isEnabled()).resolves.toBe(false);
        });

        it("returns false from isAvailable when not enabled and does not check sidecar health", async () => {
            mockGetSystemSettings.mockResolvedValueOnce({
                tidalEnabled: false,
                tidalAccessToken: "a",
                tidalRefreshToken: "r",
            });
            const healthSpy = jest
                .spyOn(tidalService, "isSidecarHealthy")
                .mockResolvedValue(true);

            await expect(tidalService.isAvailable()).resolves.toBe(false);
            expect(healthSpy).not.toHaveBeenCalled();
        });

        it("returns sidecar health result from isAvailable when enabled", async () => {
            mockGetSystemSettings.mockResolvedValueOnce({
                tidalEnabled: true,
                tidalAccessToken: "a",
                tidalRefreshToken: "r",
            });
            const healthSpy = jest
                .spyOn(tidalService, "isSidecarHealthy")
                .mockResolvedValue(true);

            await expect(tidalService.isAvailable()).resolves.toBe(true);
            expect(healthSpy).toHaveBeenCalledTimes(1);
        });
    });

    describe("credential and token helpers", () => {
        it("getCredentials falls back to raw stored tokens when decrypt returns empty or throws", async () => {
            mockPrisma.systemSettings.findUnique.mockResolvedValueOnce({
                id: "default",
                tidalAccessToken: "raw-access",
                tidalRefreshToken: "raw-refresh",
                tidalUserId: null,
                tidalCountryCode: null,
                tidalQuality: null,
                tidalFileTemplate: null,
            });
            mockDecrypt.mockReturnValueOnce("").mockImplementationOnce(() => {
                throw new Error("bad decrypt");
            });

            const creds = await (tidalService as any).getCredentials();

            expect(mockPrisma.systemSettings.findUnique).toHaveBeenCalledWith({
                where: { id: "default" },
            });
            expect(mockDecrypt).toHaveBeenNthCalledWith(1, "raw-access");
            expect(mockDecrypt).toHaveBeenNthCalledWith(2, "raw-refresh");
            expect(creds).toMatchObject({
                accessToken: "raw-access",
                refreshToken: "raw-refresh",
                userId: "",
                countryCode: "US",
                quality: "HIGH",
                fileTemplate:
                    "{album.artist}/{album.title}/{item.number:02d}. {item.title}",
            });
        });

        it("getCredentials returns null when decrypt throws in fail-closed mode", async () => {
            mockConfig.settingsDecryptFailClosed = true;
            mockPrisma.systemSettings.findUnique.mockResolvedValueOnce({
                id: "default",
                tidalAccessToken: "encrypted-access",
                tidalRefreshToken: "encrypted-refresh",
            });
            mockDecrypt.mockImplementationOnce(() => {
                throw new Error("bad decrypt");
            });

            const creds = await (tidalService as any).getCredentials();

            expect(creds).toBeNull();
            expect(mockLogger.error).toHaveBeenCalledWith(
                "Credential decryption failed closed",
            );
        });

        it("saveTokens encrypts both tokens and persists the encrypted payload", async () => {
            await tidalService.saveTokens({
                accessToken: "plain-access",
                refreshToken: "plain-refresh",
                userId: "tidal-user",
                countryCode: "CA",
            });

            expect(mockEncrypt).toHaveBeenNthCalledWith(1, "plain-access");
            expect(mockEncrypt).toHaveBeenNthCalledWith(2, "plain-refresh");
            expect(mockPrisma.systemSettings.update).toHaveBeenCalledWith({
                where: { id: "default" },
                data: {
                    tidalAccessToken: "enc:plain-access",
                    tidalRefreshToken: "enc:plain-refresh",
                    tidalUserId: "tidal-user",
                    tidalCountryCode: "CA",
                },
            });
            expect(mockLogger.debug).toHaveBeenCalledWith("Tokens saved");
        });

        it("refreshAccessToken calls sidecar and persists refreshed access token", async () => {
            const source = {
                tidalAccessToken: "stored-access",
                tidalRefreshToken: "stored-refresh",
            };
            mockPrisma.systemSettings.findUnique.mockResolvedValueOnce(source);
            mockPrisma.systemSettings.updateMany.mockResolvedValueOnce({
                count: 1,
            });
            mockClient.post.mockResolvedValueOnce({
                data: {
                    access_token: "new-access",
                    user_id: "tidal-22",
                    country_code: "NL",
                },
            });

            await expect(tidalService.refreshAccessToken()).resolves.toBe(true);
            expect(mockClient.post).toHaveBeenCalledWith("/auth/refresh", {
                refresh_token: "dec:stored-refresh",
            });
            expect(mockPrisma.systemSettings.updateMany).toHaveBeenCalledWith({
                where: {
                    id: "default",
                    ...source,
                    tidalCountryCode: null,
                    tidalUserId: null,
                },
                data: {
                    tidalAccessToken: "enc:new-access",
                    tidalRefreshToken: "enc:dec:stored-refresh",
                    tidalUserId: "tidal-22",
                    tidalCountryCode: "NL",
                },
            });
        });

        it("omits credential storage errors when a connection test fails", async () => {
            mockPrisma.systemSettings.findUnique.mockRejectedValueOnce(
                new Error("private-storage"),
            );
            await expect(tidalService.verifySession()).resolves.toEqual({
                valid: false,
            });
            expect(mockLogger.error.mock.calls).toEqual([
                ["Failed to read credentials"],
            ]);
            expect(mockClient.post).not.toHaveBeenCalled();
        });

        it("keeps a rejected sidecar refresh out of session verification logs", async () => {
            const credentials = {
                tidalAccessToken: "test-access",
                tidalRefreshToken: "test-refresh",
            };
            mockPrisma.systemSettings.findUnique
                .mockResolvedValueOnce(credentials)
                .mockResolvedValueOnce(credentials);
            mockClient.post
                .mockRejectedValueOnce({ response: { status: 401 } })
                .mockRejectedValueOnce({
                    response: { data: { token: "private-response" } },
                    message: "private-message",
                });
            await expect(tidalService.verifySession()).resolves.toEqual({
                valid: false,
            });
            expect(mockClient.post).toHaveBeenCalledTimes(2);
            expect(mockLogger.error.mock.calls).toEqual([
                ["Token refresh failed"],
            ]);
        });

        it("refreshAccessToken returns false without logging sidecar details", async () => {
            jest.spyOn(tidalService as any, "getCredentials").mockResolvedValue(
                baseCreds,
            );
            mockClient.post.mockRejectedValueOnce({
                response: { data: { error: "invalid_refresh_token" } },
                message: "refresh failed",
            });

            await expect(tidalService.refreshAccessToken()).resolves.toBe(
                false,
            );
            expect(mockLogger.error).toHaveBeenCalledWith(
                "Token refresh failed",
            );
        });
    });

    describe("auth flow", () => {
        it("pollDeviceAuth returns token payload on success", async () => {
            const tokenPayload = {
                access_token: "access",
                refresh_token: "refresh",
                token_type: "Bearer",
                expires_in: 3600,
                user_id: "uid",
                country_code: "US",
                username: "listener",
            };
            mockClient.post.mockResolvedValueOnce({ data: tokenPayload });

            await expect(
                tidalService.pollDeviceAuth("device-code"),
            ).resolves.toEqual(tokenPayload);
            expect(mockClient.post).toHaveBeenCalledWith("/auth/token", {
                device_code: "device-code",
            });
        });

        it("pollDeviceAuth returns null while authorization is pending (HTTP 428)", async () => {
            mockClient.post.mockRejectedValueOnce({
                response: { status: 428 },
            });

            await expect(
                tidalService.pollDeviceAuth("device-code"),
            ).resolves.toBeNull();
        });

        it("recognizes a slowdown for the admin sign-in", async () => {
            mockClient.post.mockRejectedValueOnce({
                response: { status: 428, data: { error: "slow_down" } },
            });
            await expect(tidalService.pollDeviceAuth("test")).resolves.toBe(
                "slow_down",
            );
        });

        it("recognizes a rejected code for the admin sign-in", async () => {
            mockClient.post.mockRejectedValueOnce({
                response: {
                    status: 400,
                    data: { error: "authorization_failed" },
                },
            });
            await expect(
                tidalService.pollDeviceAuth("test"),
            ).rejects.toMatchObject({
                name: "InvalidTidalTokenResponse",
            });
        });

        it("verifySession returns valid=true for a valid session", async () => {
            jest.spyOn(tidalService as any, "getCredentials").mockResolvedValue(
                baseCreds,
            );
            mockClient.post.mockResolvedValueOnce({
                data: { user_id: "user-1", country_code: "SE" },
            });

            await expect(tidalService.verifySession()).resolves.toEqual({
                valid: true,
                userId: "user-1",
                countryCode: "SE",
            });
            expect(mockClient.post).toHaveBeenCalledWith("/auth/session", {
                access_token: "access-token",
                user_id: "user-1",
                country_code: "US",
            });
        });

        it("verifySession refreshes token and retries once after 401", async () => {
            const getCredentialsSpy = jest
                .spyOn(tidalService as any, "getCredentials")
                .mockResolvedValue(baseCreds);
            mockClient.post
                .mockRejectedValueOnce({ response: { status: 401 } })
                .mockResolvedValueOnce(refreshReply)
                .mockResolvedValueOnce({
                    data: { user_id: "user-1", country_code: "DK" },
                });

            await expect(tidalService.verifySession()).resolves.toEqual({
                valid: true,
                userId: "user-1",
                countryCode: "DK",
            });
            expect(mockClient.post).toHaveBeenNthCalledWith(
                2,
                "/auth/refresh",
                { refresh_token: baseCreds.refreshToken },
            );
            expect(getCredentialsSpy).toHaveBeenCalledTimes(3);
            expect(mockClient.post).toHaveBeenCalledTimes(3);
        });
    });

    describe("search", () => {
        it("search sends credentials via Authorization header, not the URL", async () => {
            const creds = {
                ...baseCreds,
                accessToken: "access token/+",
                userId: "user/one",
            };
            const searchData = { tracks: [{ id: 1 }], albums: [], artists: [] };
            jest.spyOn(tidalService as any, "getCredentials").mockResolvedValue(
                creds,
            );
            mockClient.post.mockResolvedValueOnce({ data: searchData });

            await expect(tidalService.search("nujabes")).resolves.toEqual(
                searchData,
            );
            expect(mockClient.post).toHaveBeenCalledWith(
                "/search",
                { query: "nujabes" },
                {
                    headers: {
                        Authorization: `Bearer ${creds.accessToken}`,
                        "x-tidal-user-id": creds.userId,
                        "x-tidal-country-code": creds.countryCode,
                    },
                },
            );
            expect(String(mockClient.post.mock.calls[0][0])).not.toContain(
                "access_token",
            );
        });

        it("search refreshes token and retries after 401", async () => {
            jest.spyOn(tidalService as any, "getCredentials").mockResolvedValue(
                baseCreds,
            );
            mockClient.post
                .mockRejectedValueOnce({ response: { status: 401 } })
                .mockResolvedValueOnce(refreshReply)
                .mockResolvedValueOnce({
                    data: { tracks: [], albums: [{ id: 7 }], artists: [] },
                });

            await expect(tidalService.search("retry me")).resolves.toEqual({
                tracks: [],
                albums: [{ id: 7 }],
                artists: [],
            });
            expect(mockClient.post).toHaveBeenNthCalledWith(
                2,
                "/auth/refresh",
                { refresh_token: baseCreds.refreshToken },
            );
            expect(mockClient.post).toHaveBeenCalledTimes(3);
        });

        it("search throws unauthenticated error when credentials are missing", async () => {
            jest.spyOn(tidalService as any, "getCredentials").mockResolvedValue(
                null,
            );

            await expect(tidalService.search("anything")).rejects.toThrow(
                "TIDAL not authenticated",
            );
            expect(mockClient.post).not.toHaveBeenCalled();
        });
    });

    describe("findAlbum", () => {
        it("tries later symbol-title queries and stops after a match", async () => {
            const searchSpy = jest
                .spyOn(tidalService, "search")
                .mockResolvedValueOnce({
                    tracks: [],
                    artists: [],
                    albums: [],
                })
                .mockResolvedValueOnce({
                    tracks: [],
                    artists: [],
                    albums: [
                        {
                            id: 11,
                            title: "+",
                            artist: "Ed Sheeran",
                            numberOfTracks: 12,
                            releaseDate: null,
                            type: "ALBUM",
                            quality: "LOSSLESS",
                            cover: null,
                        },
                    ],
                })
                .mockResolvedValueOnce({
                    tracks: [],
                    artists: [],
                    albums: [
                        {
                            id: 22,
                            title: "- (Deluxe)",
                            artist: "Ed Sheeran",
                            numberOfTracks: 21,
                            releaseDate: null,
                            type: "ALBUM",
                            quality: "LOSSLESS",
                            cover: null,
                        },
                    ],
                });

            await expect(
                tidalService.findAlbum("Ed Sheeran", "−"),
            ).resolves.toEqual({
                albumId: 22,
                title: "- (Deluxe)",
                artist: "Ed Sheeran",
                numberOfTracks: 21,
            });
            expect(searchSpy.mock.calls.map(([query]) => query)).toEqual([
                "Ed Sheeran −",
                "Ed Sheeran -",
                "Ed Sheeran minus",
            ]);
        });

        it("prefers exact normalized album+artist match over weaker candidates", async () => {
            jest.spyOn(tidalService, "search").mockResolvedValue({
                tracks: [],
                artists: [],
                albums: [
                    {
                        id: 11,
                        title: "Great Album Deluxe Edition",
                        artist: "Wrong Artist",
                        numberOfTracks: 10,
                        releaseDate: null,
                        type: "ALBUM",
                        quality: "HIGH",
                        cover: null,
                    },
                    {
                        id: 22,
                        title: "Great Album (Deluxe Edition)",
                        artist: "Artist Name",
                        numberOfTracks: 12,
                        releaseDate: null,
                        type: "ALBUM",
                        quality: "LOSSLESS",
                        cover: null,
                    },
                ],
            });

            await expect(
                tidalService.findAlbum(
                    "Artist Name",
                    "Great Album - Deluxe Edition",
                ),
            ).resolves.toEqual({
                albumId: 22,
                title: "Great Album (Deluxe Edition)",
                artist: "Artist Name",
                numberOfTracks: 12,
            });
        });

        it("returns null when no candidate passes artist and title verification", async () => {
            jest.spyOn(tidalService, "search").mockResolvedValue({
                tracks: [],
                artists: [],
                albums: [
                    {
                        id: 101,
                        title: "Unexpected Pick",
                        artist: "Artist A",
                        numberOfTracks: 8,
                        releaseDate: null,
                        type: "EP",
                        quality: "HIGH",
                        cover: null,
                    },
                    {
                        id: 202,
                        title: "Another Record",
                        artist: "Artist B",
                        numberOfTracks: 11,
                        releaseDate: null,
                        type: "ALBUM",
                        quality: "HIGH",
                        cover: null,
                    },
                ],
            });

            await expect(
                tidalService.findAlbum("Different Artist", "Nonexistent Title"),
            ).resolves.toBeNull();
            expect(mockLogger.debug).toHaveBeenCalledWith(
                "No acceptable album match found",
                {
                    artistName: "Different Artist",
                    albumTitle: "Nonexistent Title",
                    releaseKind: null,
                    candidateCount: 2,
                    queryCount: 1,
                },
            );
            expect(mockLogger.debug).toHaveBeenCalledTimes(1);
        });

        it("rejects an exact title when the candidate artist is wrong", async () => {
            jest.spyOn(tidalService, "search").mockResolvedValue({
                tracks: [],
                artists: [],
                albums: [
                    {
                        id: 303,
                        title: "Trophies",
                        artist: "Young Money",
                        numberOfTracks: 1,
                        releaseDate: null,
                        type: "SINGLE",
                        quality: "HIGH",
                        cover: null,
                    },
                ],
            });

            await expect(
                tidalService.findAlbum("Drake", "Trophies"),
            ).resolves.toBeNull();
        });

        it.each([
            ["single", ["ALBUM", "EP", "SINGLE"], 3],
            ["single", ["ALBUM", "EP"], 2],
            ["single", ["ALBUM"], null],
            ["ep", ["SINGLE", "ALBUM", "EP"], 3],
            ["ep", ["SINGLE"], 1],
            ["album", ["SINGLE", "EP", "ALBUM"], 3],
            ["album", ["SINGLE"], null],
            ["single", ["PLAYLIST"], 1],
            [null, ["ALBUM", "SINGLE"], 1],
        ] as const)(
            "for a requested kind of %s picks from TIDAL types %j album %s",
            async (releaseKind, types, albumId) => {
                jest.spyOn(tidalService, "search").mockResolvedValue({
                    tracks: [],
                    artists: [],
                    albums: types.map((type, index) => ({
                        id: index + 1,
                        title: "Royals",
                        artist: "Lorde",
                        numberOfTracks: 1,
                        releaseDate: null,
                        type,
                        quality: "LOSSLESS",
                        cover: null,
                    })),
                });

                const match = await tidalService.findAlbum(
                    "Lorde",
                    "Royals",
                    releaseKind,
                );

                expect(match?.albumId ?? null).toBe(albumId);
            },
        );

        it("returns null and logs when album search throws", async () => {
            jest.spyOn(tidalService, "search").mockRejectedValue(
                new Error("search down"),
            );

            await expect(tidalService.findAlbum("A", "B")).resolves.toBeNull();
            expect(tidalService.search).toHaveBeenCalledTimes(1);
            expect(mockLogger.error).toHaveBeenCalledWith(
                "Album search failed",
            );
        });
    });

    describe("saveSong", () => {
        const options = { requireLossless: false };
        beforeEach(() => {
            jest.spyOn(tidalService as any, "getCredentials").mockResolvedValue(
                baseCreds,
            );
        });

        it.each([
            [null, "LOSSLESS"],
            // The reported quality is the stream's, not the kept file's.
            ["same_track", null],
            ["other_file", null],
        ])("saves a song and reports %s", async (existing_file, quality) => {
            mockClient.post.mockResolvedValueOnce({
                data: {
                    relative_path: "Artist/Track.flac",
                    quality: "LOSSLESS",
                    existing_file,
                },
            });

            await expect(
                tidalService.saveSong(27, { requireLossless: true }),
            ).resolves.toEqual({
                relativePath: "Artist/Track.flac",
                existingFile: existing_file,
                quality,
            });
            expect(mockClient.post).toHaveBeenCalledWith(
                "/download/song",
                {
                    track_id: 27,
                    quality: "LOSSLESS",
                    output_template: "{album.artist}/{item.title}",
                    require_lossless: true,
                },
                expect.any(Object),
            );
        });

        it.each([
            { relative_path: "a.flac", quality: "LOSSLESS" },
            { relative_path: "a.flac", existing_file: "replaced" },
            { relative_path: "", existing_file: null },
        ])("rejects a reply that does not say what it did %#", async (data) => {
            mockClient.post.mockResolvedValueOnce({ data });
            await expect(tidalService.saveSong(28, options)).rejects.toThrow(
                "Invalid TIDAL track download",
            );
        });

        it.each(["lossless_unavailable", "no_safe_publish"])(
            "reports the final refusal %s as its own error",
            async (code) => {
                mockClient.post.mockRejectedValueOnce({
                    response: { status: 409, data: { detail: { code } } },
                });
                const refused = tidalService.saveSong(29, options);
                await expect(refused).rejects.toBeInstanceOf(
                    TidalTrackRefusedError,
                );
                await expect(refused).rejects.toMatchObject({ reason: code });
            },
        );

        it("stops at an outdated sidecar instead of using another endpoint", async () => {
            mockClient.post.mockRejectedValueOnce({
                response: { status: 404, data: { detail: "Not Found" } },
            });
            await expect(
                tidalService.saveSong(30, options),
            ).rejects.toBeInstanceOf(OutdatedSidecarError);
            expect(mockClient.post).toHaveBeenCalledTimes(1);
        });

        it.each([
            { response: { status: 409, data: { error: "busy" } } },
            { response: { status: 500 } },
        ])("passes a temporary failure through %#", async (error) => {
            mockClient.post.mockRejectedValueOnce(error);
            await expect(tidalService.saveSong(31, options)).rejects.toBe(
                error,
            );
        });

        it("refreshes a rejected token once", async () => {
            jest.spyOn(tidalService as any, "getCredentials")
                .mockResolvedValueOnce(baseCreds)
                .mockResolvedValueOnce(baseCreds)
                .mockResolvedValueOnce({
                    ...baseCreds,
                    accessToken: "new-access-token",
                });
            mockClient.post
                .mockRejectedValueOnce({ response: { status: 401 } })
                .mockResolvedValueOnce(refreshReply)
                .mockResolvedValueOnce({
                    data: { relative_path: "a.flac", existing_file: null },
                });
            await expect(
                tidalService.saveSong(32, options),
            ).resolves.toMatchObject({ relativePath: "a.flac" });
            expect(mockClient.post.mock.calls.map(([path]) => path)).toEqual([
                "/download/song",
                "/auth/refresh",
                "/download/song",
            ]);
        });
    });

    describe("downloadTrack", () => {
        it("downloads a track with header credentials, quality, and output template", async () => {
            jest.spyOn(tidalService as any, "getCredentials").mockResolvedValue(
                baseCreds,
            );
            const downloadResult = {
                track_id: 9001,
                title: "Track",
                artist: "Artist",
                album: "Album",
                quality: "LOSSLESS",
                file_path: "/music/Artist/Track.flac",
                relative_path: "Artist/Track.flac",
                file_size: 12345,
            };
            mockClient.post.mockResolvedValueOnce({ data: downloadResult });

            await expect(tidalService.downloadTrack(9001)).resolves.toEqual({
                relativePath: "Artist/Track.flac",
                quality: "LOSSLESS",
                existingFile: null,
            });
            expect(mockClient.post).toHaveBeenCalledWith(
                "/download/track",
                {
                    track_id: 9001,
                    quality: "LOSSLESS",
                    output_template: "{album.artist}/{item.title}",
                },
                {
                    headers: {
                        Authorization: `Bearer ${baseCreds.accessToken}`,
                        "x-tidal-user-id": baseCreds.userId,
                        "x-tidal-country-code": baseCreds.countryCode,
                    },
                },
            );
            expect(String(mockClient.post.mock.calls[0][0])).not.toContain(
                "access_token",
            );
        });

        it.each([{}, { relative_path: "", quality: "LOSSLESS" }])(
            "rejects an unusable track reply %#",
            async (data) => {
                jest.spyOn(
                    tidalService as any,
                    "getCredentials",
                ).mockResolvedValue(baseCreds);
                mockClient.post.mockResolvedValueOnce({ data });

                await expect(tidalService.downloadTrack(28)).rejects.toThrow(
                    "Invalid TIDAL track download",
                );
            },
        );

        it("rethrows the original downloadTrack 401 when refresh fails", async () => {
            jest.spyOn(tidalService as any, "getCredentials").mockResolvedValue(
                baseCreds,
            );
            const unauthorized = { response: { status: 401 } };
            mockClient.post
                .mockRejectedValueOnce(unauthorized)
                .mockRejectedValueOnce(new Error("refresh failed"));

            await expect(tidalService.downloadTrack(24)).rejects.toBe(
                unauthorized,
            );
            expect(mockClient.post).toHaveBeenCalledTimes(2);
            expect(mockClient.post).toHaveBeenNthCalledWith(
                2,
                "/auth/refresh",
                { refresh_token: baseCreds.refreshToken },
            );
        });

        it("rethrows a downloadTrack 500 without refreshing", async () => {
            jest.spyOn(tidalService as any, "getCredentials").mockResolvedValue(
                baseCreds,
            );
            const serverError = { response: { status: 500 } };
            mockClient.post.mockRejectedValueOnce(serverError);

            await expect(tidalService.downloadTrack(25)).rejects.toBe(
                serverError,
            );
            expect(mockClient.post).toHaveBeenCalledTimes(1);
            expect(mockPrisma.systemSettings.updateMany).not.toHaveBeenCalled();
        });

        it("reloads credentials before retrying downloadTrack after refresh", async () => {
            const refreshedCreds = {
                ...baseCreds,
                accessToken: "new-access-token",
            };
            const getCredentialsSpy = jest
                .spyOn(tidalService as any, "getCredentials")
                .mockResolvedValueOnce(baseCreds)
                .mockResolvedValueOnce(baseCreds)
                .mockResolvedValueOnce(refreshedCreds);
            const retriedPayload = {
                track_id: 26,
                title: "Retried Track",
                artist: "Artist",
                album: "Album",
                quality: "LOSSLESS",
                file_path: "/music/retried-track.flac",
                relative_path: "retried-track.flac",
                file_size: 43,
            };
            mockClient.post
                .mockRejectedValueOnce({ response: { status: 401 } })
                .mockResolvedValueOnce(refreshReply)
                .mockResolvedValueOnce({ data: retriedPayload });

            await expect(tidalService.downloadTrack(26)).resolves.toMatchObject(
                { relativePath: retriedPayload.relative_path },
            );
            expect(getCredentialsSpy).toHaveBeenCalledTimes(3);
            expect(mockClient.post).toHaveBeenNthCalledWith(
                2,
                "/auth/refresh",
                { refresh_token: baseCreds.refreshToken },
            );
            expect(mockClient.post).toHaveBeenCalledTimes(3);
            expect(mockClient.post).toHaveBeenNthCalledWith(
                3,
                "/download/track",
                expect.any(Object),
                expect.objectContaining({
                    headers: expect.objectContaining({
                        Authorization: `Bearer ${refreshedCreds.accessToken}`,
                    }),
                }),
            );
        });
    });

    describe("downloadAlbum", () => {
        it("downloads an album with header credentials, quality, and output template", async () => {
            jest.spyOn(tidalService as any, "getCredentials").mockResolvedValue(
                baseCreds,
            );
            const albumPayload = {
                album_id: 77,
                album_title: "Album",
                artist: "Artist",
                total_tracks: 2,
                downloaded: 2,
                failed: 0,
                tracks: [],
                errors: [],
            };
            mockClient.post.mockResolvedValueOnce({ data: albumPayload });

            await expect(tidalService.downloadAlbum(77)).resolves.toEqual(
                albumPayload,
            );
            expect(mockClient.post).toHaveBeenCalledWith(
                "/download/album",
                {
                    album_id: 77,
                    quality: "LOSSLESS",
                    output_template: "{album.artist}/{item.title}",
                },
                {
                    headers: {
                        Authorization: `Bearer ${baseCreds.accessToken}`,
                        "x-tidal-user-id": baseCreds.userId,
                        "x-tidal-country-code": baseCreds.countryCode,
                    },
                },
            );
            expect(String(mockClient.post.mock.calls[0][0])).not.toContain(
                "access_token",
            );
        });

        it("reloads credentials before retrying downloadAlbum after refresh", async () => {
            const refreshedCreds = {
                ...baseCreds,
                accessToken: "new-access-token",
            };
            const getCredentialsSpy = jest
                .spyOn(tidalService as any, "getCredentials")
                .mockResolvedValueOnce(baseCreds)
                .mockResolvedValueOnce(baseCreds)
                .mockResolvedValueOnce(refreshedCreds);
            const retriedAlbumPayload = {
                album_id: 92,
                album_title: "Retried Album",
                artist: "Artist",
                total_tracks: 1,
                downloaded: 1,
                failed: 0,
                tracks: [],
                errors: [],
            };
            mockClient.post
                .mockRejectedValueOnce({ response: { status: 401 } })
                .mockResolvedValueOnce(refreshReply)
                .mockResolvedValueOnce({ data: retriedAlbumPayload });

            await expect(tidalService.downloadAlbum(92)).resolves.toEqual(
                retriedAlbumPayload,
            );
            expect(getCredentialsSpy).toHaveBeenCalledTimes(3);
            expect(mockClient.post).toHaveBeenNthCalledWith(
                2,
                "/auth/refresh",
                { refresh_token: baseCreds.refreshToken },
            );
            expect(mockClient.post).toHaveBeenCalledTimes(3);
            expect(mockClient.post).toHaveBeenNthCalledWith(
                3,
                "/download/album",
                expect.any(Object),
                expect.objectContaining({
                    headers: expect.objectContaining({
                        Authorization: `Bearer ${refreshedCreds.accessToken}`,
                    }),
                }),
            );
        });
    });
});
