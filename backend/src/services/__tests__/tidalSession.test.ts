const mockPost = jest.fn();
const mockCreate = jest.fn(() => ({ post: mockPost }));
const mockFind = jest.fn();
const mockUpdate = jest.fn();
const mockUpdateMany = jest.fn();
const mockLog = jest.fn();
const mockLogger = {
    error: mockLog,
    warn: mockLog,
    debug: mockLog,
    child: () => mockLogger,
};

jest.mock("../../config", () => ({
    config: {
        tidal: { sidecarUrl: "http://tidal-streamer:8585" },
        settingsDecryptFailClosed: true,
    },
}));
jest.mock("axios", () => ({ create: mockCreate }));
jest.mock("../../utils/logger", () => ({ logger: mockLogger }));
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
    invalidateSystemSettingsCache: jest.fn(),
}));
jest.mock("../../utils/db", () => ({
    prisma: {
        systemSettings: {
            findUnique: mockFind,
            update: mockUpdate,
            updateMany: mockUpdateMany,
        },
    },
}));
jest.mock("../../utils/encryption", () => ({
    encrypt: (token: string) => "encoded-" + token,
    decrypt: (token: string) => token.slice("encoded-".length),
}));

import { tidalService } from "../tidal";

const current = {
    tidalAccessToken: "encoded-test-access",
    tidalRefreshToken: "encoded-test-refresh",
    tidalCountryCode: "DE",
    tidalUserId: "7",
};
const response = { access_token: "updated", country_code: "DE", user_id: "7" };
const refused = { response: { status: 401 } };
const device = {
    device_code: "device",
    user_code: "code",
    verification_uri: "link.tidal.com",
    verification_uri_complete: "link.tidal.com/code",
    expires_in: 300,
    interval: 5,
};

beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    mockFind.mockReset().mockResolvedValue(current);
    mockPost.mockReset();
    mockUpdateMany.mockReset().mockResolvedValue({ count: 1 });
});

describe("TIDAL admin credentials", () => {
    it("keeps credentials at the configured sidecar", () => {
        jest.isolateModules(() => {
            require("../tidal");
        });
        expect(mockCreate).toHaveBeenCalledTimes(1);
        expect(mockCreate).toHaveBeenCalledWith(
            expect.objectContaining({ maxRedirects: 0 }),
        );
    });

    it("does not refresh a new account for an old session failure", async () => {
        mockFind.mockResolvedValueOnce(current).mockResolvedValue({
            ...current,
            tidalRefreshToken: "encoded-next",
            tidalUserId: "8",
        });
        mockPost.mockRejectedValueOnce(refused);
        await expect(tidalService.verifySession()).resolves.toEqual({
            valid: false,
        });
        expect(mockPost).toHaveBeenCalledTimes(1);
        expect(mockUpdateMany).not.toHaveBeenCalled();
    });

    it("does not retry a search with a replacement login", async () => {
        mockFind.mockResolvedValueOnce(current).mockResolvedValue({
            ...current,
            tidalRefreshToken: "encoded-next",
            tidalUserId: "8",
        });
        mockPost
            .mockRejectedValueOnce(refused)
            .mockResolvedValueOnce({ data: {} });
        await expect(tidalService.search("original query")).rejects.toBe(
            refused,
        );
        expect(mockPost).toHaveBeenCalledTimes(1);
    });
});

describe("TIDAL admin retry limit", () => {
    it("does not replay a sidecar HTTP 400", async () => {
        const error = { response: { status: 400 } };
        mockPost.mockRejectedValueOnce(error);
        await expect(tidalService.downloadTrack(22)).rejects.toBe(error);
        expect(mockPost).toHaveBeenCalledTimes(1);
        expect(mockUpdateMany).not.toHaveBeenCalled();
    });

    it("does not submit a stale refresh after the country changes", async () => {
        mockFind.mockResolvedValueOnce(current).mockResolvedValue({
            ...current,
            tidalCountryCode: "CA",
        });
        mockPost
            .mockRejectedValueOnce(refused)
            .mockResolvedValueOnce({ data: response });
        await expect(tidalService.verifySession()).resolves.toEqual({
            valid: false,
        });
        expect(mockPost).toHaveBeenCalledTimes(1);
        expect(mockUpdateMany).not.toHaveBeenCalled();
    });
    it("rejects a session that is still unauthorized after one refresh", async () => {
        mockPost
            .mockRejectedValueOnce(refused)
            .mockResolvedValueOnce({ data: response })
            .mockRejectedValueOnce(refused)
            .mockResolvedValueOnce({ data: response });
        await expect(tidalService.verifySession()).resolves.toEqual({
            valid: false,
        });
        expect(mockPost).toHaveBeenNthCalledWith(2, "/auth/refresh", {
            refresh_token: "test-refresh",
        });
        expect(mockUpdateMany).toHaveBeenCalledTimes(1);
        expect(mockPost).toHaveBeenCalledTimes(3);
    });

    it("returns the second authorization failure to the search caller", async () => {
        const second = { response: { status: 401 }, name: "second" };
        mockPost
            .mockRejectedValueOnce(refused)
            .mockResolvedValueOnce({ data: response })
            .mockRejectedValueOnce(second)
            .mockResolvedValueOnce({
                data: { tracks: [], albums: [], artists: [] },
            });
        await expect(tidalService.search("query")).rejects.toBe(second);
        expect(mockPost).toHaveBeenNthCalledWith(2, "/auth/refresh", {
            refresh_token: "test-refresh",
        });
        expect(mockUpdateMany).toHaveBeenCalledTimes(1);
        expect(mockPost).toHaveBeenCalledTimes(3);
    });

    it("rereads credentials before the second request", async () => {
        mockFind
            .mockResolvedValueOnce(current)
            .mockResolvedValueOnce(current)
            .mockResolvedValueOnce({
                ...current,
                tidalAccessToken: "encoded-updated",
            });
        mockPost
            .mockRejectedValueOnce(refused)
            .mockResolvedValueOnce({ data: response })
            .mockResolvedValueOnce({
                data: { valid: true, user_id: 7, country_code: "DE" },
            });
        await expect(tidalService.verifySession()).resolves.toEqual({
            valid: true,
            userId: "7",
            countryCode: "DE",
        });
        expect(mockPost).toHaveBeenLastCalledWith("/auth/session", {
            access_token: "updated",
            user_id: "7",
            country_code: "DE",
        });
        expect(mockUpdateMany).toHaveBeenCalledTimes(1);
        expect(mockUpdate).not.toHaveBeenCalled();
    });
});

describe("TIDAL admin sidecar replies", () => {
    it.each([
        { valid: false, user_id: "7", country_code: "DE" },
        { valid: true, user_id: "8", country_code: "DE" },
        {},
        { user_id: [], country_code: "DE" },
    ])("ignores an invalid session response", async (data) => {
        mockPost.mockResolvedValueOnce({ data });
        await expect(tidalService.verifySession()).resolves.toEqual({
            valid: false,
        });
        expect(mockPost).toHaveBeenCalledTimes(1);
    });

    it("keeps unexpected device fields out of admin responses", async () => {
        mockPost.mockResolvedValueOnce({
            data: { ...device, access_token: "private-marker" },
        });
        await expect(tidalService.initiateDeviceAuth()).resolves.toEqual(
            device,
        );
        expect(mockPost).toHaveBeenCalledTimes(1);
    });

    it.each([
        { interval: 0 },
        { expires_in: -1 },
        { verification_uri_complete: { url: "private-marker" } },
        { device_code: "" },
        { verification_uri_complete: "http://link.tidal.com/plain" },
        { verification_uri: "https://example.org" },
        { verification_uri_complete: "https://user@link.tidal.com/code" },
    ])("rejects invalid device auth fields", async (fields) => {
        mockPost.mockResolvedValueOnce({ data: { ...device, ...fields } });
        await expect(tidalService.initiateDeviceAuth()).rejects.toThrow(
            "Invalid TIDAL device response",
        );
        expect(mockPost).toHaveBeenCalledTimes(1);
    });

    it.each([
        { refresh_token: "" },
        { access_token: [] },
        { user_id: null },
        { country_code: "" },
    ])("rejects invalid token replies before storage", async (fields) => {
        mockPost.mockResolvedValueOnce({
            data: {
                ...response,
                refresh_token: "refresh",
                expires_in: 3600,
                token_type: "Bearer",
                ...fields,
            },
        });
        await expect(tidalService.pollDeviceAuth("code")).rejects.toThrow(
            "Invalid TIDAL token response",
        );
        expect(mockUpdate).not.toHaveBeenCalled();
    });
});

describe("TIDAL refresh persistence", () => {
    it("withholds a retry when a sign-in replaces a just-upgraded legacy envelope", async () => {
        // All three stored forms decrypt to the same provider token.
        const legacy = {
            ...current,
            tidalRefreshToken: "legacy--test-refresh",
        };
        mockFind
            .mockResolvedValueOnce(legacy)
            .mockResolvedValueOnce(legacy)
            .mockResolvedValueOnce({
                ...current,
                tidalAccessToken: "rotated-signed-in-again",
                tidalRefreshToken: "rotated-test-refresh",
            });
        mockPost
            .mockRejectedValueOnce(refused)
            .mockResolvedValueOnce({ data: response })
            .mockResolvedValueOnce({
                data: { tracks: [], albums: [], artists: [] },
            });
        await expect(tidalService.search("original query")).rejects.toBe(
            refused,
        );
        expect(mockUpdateMany).toHaveBeenCalledTimes(1);
        expect(mockUpdateMany.mock.calls[0][0].data.tidalRefreshToken).toBe(
            "encoded-test-refresh",
        );
        expect(mockFind).toHaveBeenCalledTimes(3);
        expect(mockPost).toHaveBeenCalledTimes(2);
    });

    it.each([
        { access_token: "" },
        { user_id: [] },
        { user_id: "8" },
        { country_code: false },
    ])("ignores a malformed refresh without a write", async (fields) => {
        mockPost.mockResolvedValueOnce({
            data: { ...response, ...fields },
        });
        await expect(tidalService.refreshAccessToken()).resolves.toBe(false);
        expect(mockUpdateMany).not.toHaveBeenCalled();
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it("does not retry against another sign-in when a refresh loses its write", async () => {
        mockUpdateMany.mockResolvedValueOnce({ count: 0 });
        mockPost
            .mockRejectedValueOnce(refused)
            .mockResolvedValueOnce({ data: response })
            .mockResolvedValueOnce({ data: response });
        await expect(tidalService.verifySession()).resolves.toEqual({
            valid: false,
        });
        expect(mockPost).toHaveBeenCalledTimes(2);
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it("omits service errors from the failed album lookup event", async () => {
        mockPost.mockRejectedValueOnce(new Error("private-marker"));
        await expect(
            tidalService.findAlbum("Artist", "Album"),
        ).resolves.toBeNull();
        expect(mockLog.mock.calls).toEqual([["Album search failed"]]);
    });
});
