import path from "path";
import { FileAttribute } from "slsk-client";
import type { SearchResult, SearchTrackResult, TrackMatch } from "../soulseek";

const mockCreateSoulseekClient = jest.fn();
const mockLoginSoulseekClient = jest.fn();
const mockGetSystemSettings = jest.fn();
const mockSessionLog = jest.fn();
const mockFsExistsSync = jest.fn();
const mockFsStatSync = jest.fn();
const mockFsUnlinkSync = jest.fn();
const mockMkdir = jest.fn();
const mockRename = jest.fn();
const mockRm = jest.fn();
const mockStat = jest.fn();
const mockLogInfo = jest.fn();
const mockLogDebug = jest.fn();
const mockLogWarn = jest.fn();
const mockLogError = jest.fn();
const mockRecordSoulseekAlbumFolderDecision = jest.fn();

jest.mock("../soulseek/slskSession", () => ({
    ...jest.requireActual("../soulseek/slskSession"),
    createSoulseekClient: (...args: unknown[]) =>
        mockCreateSoulseekClient(...args),
    loginSoulseekClient: (...args: unknown[]) =>
        mockLoginSoulseekClient(...args),
}));

jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: (...args: unknown[]) => mockGetSystemSettings(...args),
}));

jest.mock("../../utils/playlistLogger", () => ({
    sessionLog: (...args: unknown[]) => mockSessionLog(...args),
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        child: () => ({
            debug: (...args: unknown[]) => mockLogDebug(...args),
            info: (...args: unknown[]) => mockLogInfo(...args),
            warn: (...args: unknown[]) => mockLogWarn(...args),
            error: (...args: unknown[]) => mockLogError(...args),
        }),
    },
}));

jest.mock("../../metrics", () => ({
    recordSoulseekAlbumFolderDecision: (...args: unknown[]) =>
        mockRecordSoulseekAlbumFolderDecision(...args),
}));

jest.mock("fs", () => ({
    __esModule: true,
    default: {
        existsSync: (...args: unknown[]) => mockFsExistsSync(...args),
        statSync: (...args: unknown[]) => mockFsStatSync(...args),
        unlinkSync: (...args: unknown[]) => mockFsUnlinkSync(...args),
    },
    existsSync: (...args: unknown[]) => mockFsExistsSync(...args),
    statSync: (...args: unknown[]) => mockFsStatSync(...args),
    unlinkSync: (...args: unknown[]) => mockFsUnlinkSync(...args),
}));

jest.mock("fs/promises", () => ({
    mkdir: (...args: unknown[]) => mockMkdir(...args),
    rename: (...args: unknown[]) => mockRename(...args),
    rm: (...args: unknown[]) => mockRm(...args),
    stat: (...args: unknown[]) => mockStat(...args),
}));

jest.mock("p-queue", () => ({
    __esModule: true,
    default: class MockPQueue {
        add<T>(task: () => Promise<T>): Promise<T> {
            return task();
        }
    },
}));

const setIntervalSpy = jest
    .spyOn(global, "setInterval")
    .mockImplementation((() => 0 as unknown as NodeJS.Timeout) as any);

const { soulseekService } =
    require("../soulseek") as typeof import("../soulseek");

const ONE_MB = 1024 * 1024;

function makeSearchResult(overrides: Partial<SearchResult> = {}): SearchResult {
    return {
        user: "user-1",
        file: "/music/Artist - Track.mp3",
        size: 6 * ONE_MB,
        slots: true,
        bitrate: 320,
        speed: 600_000,
        ...overrides,
    };
}

function makeTrackMatch(overrides: Partial<TrackMatch> = {}): TrackMatch {
    return {
        username: "user-1",
        filename: "Track.mp3",
        fullPath: "/remote/Track.mp3",
        size: 6 * ONE_MB,
        bitRate: 320,
        quality: "MP3 320",
        score: 100,
        ...overrides,
    };
}

function makeRawSearchResult(
    overrides: Partial<SearchResult> = {},
): Record<string, unknown> {
    const result = makeSearchResult(overrides);
    return {
        user: result.user,
        file: result.file,
        size: result.size,
        slots: result.slots,
        attribs:
            result.bitrate === undefined
                ? {}
                : { [FileAttribute.Bitrate]: result.bitrate },
        speed: result.speed,
    };
}

function makeClient(overrides: Record<string, unknown> = {}) {
    const listeners = new Map<string, Array<(...args: any[]) => void>>();
    const client: any = {
        search: jest.fn().mockResolvedValue([]),
        download: jest.fn().mockResolvedValue(undefined),
        destroy: jest.fn(),
        removeAllListeners: jest.fn(() => listeners.clear()),
        on: jest.fn((event: string, listener: (...args: any[]) => void) => {
            const registered = listeners.get(event) || [];
            registered.push(listener);
            listeners.set(event, registered);
            return client;
        }),
        emit: (event: string, ...args: unknown[]) => {
            for (const listener of listeners.get(event) || []) {
                listener(...args);
            }
        },
        ...overrides,
    };
    return client;
}

function expectedDownloadDestination(
    musicPath: string,
    artist: string,
    album: string,
    filename: string,
): { finalPath: string; tempPath: string } {
    const finalPath = path.join(musicPath, "Singles", artist, album, filename);
    return { finalPath, tempPath: `${finalPath}.part` };
}

function resetServiceState(): void {
    const service = soulseekService as any;
    service.client = null;
    service.connectPromise = null;
    service.lastConnectAttempt = 0;
    service.lastFailedAttempt = 0;
    service.failedUsers = new Map<
        string,
        { failures: number; lastFailure: Date }
    >();
    service.activeDownloads = 0;
    service.maxConcurrentDownloads = 0;
    service.connectedAt = null;
    service.lastSuccessfulSearch = null;
    service.consecutiveEmptySearches = 0;
    service.totalSearches = 0;
    service.totalSuccessfulSearches = 0;
}

let allowClientCreation = false;

describe("soulseek service", () => {
    afterAll(() => {
        setIntervalSpy.mockRestore();
    });

    beforeEach(() => {
        jest.clearAllMocks();
        jest.restoreAllMocks();
        mockCreateSoulseekClient.mockReset();
        allowClientCreation = false;
        resetServiceState();
        mockLoginSoulseekClient.mockResolvedValue(undefined);
        mockGetSystemSettings.mockResolvedValue({
            soulseekUsername: "test-user",
            soulseekPassword: "test-pass",
        });
        mockMkdir.mockResolvedValue(undefined);
        mockRename.mockResolvedValue(undefined);
        mockFsExistsSync.mockReturnValue(true);
        mockFsStatSync.mockReturnValue({ size: 2048 });
        mockFsUnlinkSync.mockImplementation(() => undefined);
    });

    afterEach(() => {
        if (!allowClientCreation) {
            expect(mockCreateSoulseekClient).not.toHaveBeenCalled();
        }
        allowClientCreation = false;
    });

    it("returns availability based on configured credentials", async () => {
        await expect(soulseekService.isAvailable()).resolves.toBe(true);

        mockGetSystemSettings.mockResolvedValueOnce({
            soulseekUsername: "test-user",
            soulseekPassword: "",
        });
        await expect(soulseekService.isAvailable()).resolves.toBe(false);

        mockGetSystemSettings.mockRejectedValueOnce(new Error("db error"));
        await expect(soulseekService.isAvailable()).resolves.toBe(false);
    });

    it("reports status with connection and username", async () => {
        const service = soulseekService as any;
        service.client = { search: jest.fn(), download: jest.fn() };
        mockGetSystemSettings.mockResolvedValue({
            soulseekUsername: "alice",
            soulseekPassword: "secret",
        });

        await expect(soulseekService.getStatus()).resolves.toEqual({
            connected: true,
            username: "alice",
        });
    });

    describe("connect and ensureConnected", () => {
        it("joins concurrent manual and search logins and keeps the connected session", async () => {
            allowClientCreation = true;
            const client = makeClient();
            mockCreateSoulseekClient.mockReturnValue(client);
            await Promise.all([
                soulseekService.connect(),
                soulseekService.searchTrack("Artist", "Song"),
                soulseekService.connect(),
            ]);
            await soulseekService.connect();
            expect(mockCreateSoulseekClient).toHaveBeenCalledTimes(1);
            expect(mockLoginSoulseekClient).toHaveBeenCalledTimes(1);
            expect(client.search).toHaveBeenCalledTimes(1);
            expect(JSON.stringify(mockSessionLog.mock.calls)).not.toContain(
                "test-user",
            );
            expect(JSON.stringify(mockLogInfo.mock.calls)).not.toContain(
                "test-user",
            );
        });

        it("rejects a login completed after an explicit disconnect", async () => {
            allowClientCreation = true;
            const client = makeClient();
            mockCreateSoulseekClient.mockReturnValue(client);
            mockLoginSoulseekClient.mockImplementationOnce(async () => {
                soulseekService.disconnect();
            });
            await expect(soulseekService.connect()).rejects.toThrow(
                "disconnected",
            );
            expect(client.destroy).toHaveBeenCalledTimes(1);
            expect(soulseekService.isConnected()).toBe(false);
        });

        it.each(["relogged", "server-disconnect"])(
            "rejects a candidate that reports %s before publication",
            async (event) => {
                allowClientCreation = true;
                const lost = makeClient();
                const replacement = makeClient();
                mockCreateSoulseekClient
                    .mockReturnValueOnce(lost)
                    .mockReturnValueOnce(replacement);
                mockLoginSoulseekClient.mockImplementationOnce(async () => {
                    lost.emit(event);
                });

                await expect(soulseekService.connect()).rejects.toThrow(
                    "disconnected",
                );
                expect(soulseekService.isConnected()).toBe(false);
                expect(lost.destroy).toHaveBeenCalledTimes(1);
                await soulseekService.connect();
                expect(mockLoginSoulseekClient).toHaveBeenCalledTimes(2);
                expect(replacement.destroy).not.toHaveBeenCalled();
            },
        );

        it("discards settings returned after disconnection without opening a client", async () => {
            const starting = soulseekService.connect();
            soulseekService.disconnect();
            await expect(starting).rejects.toThrow("disconnected");
            expect(mockCreateSoulseekClient).not.toHaveBeenCalled();
        });

        it("connect throws validation error when soulseek credentials are missing", async () => {
            const service = soulseekService as any;
            mockGetSystemSettings.mockResolvedValueOnce({
                soulseekUsername: "",
                soulseekPassword: "",
            });

            await expect(soulseekService.connect()).rejects.toThrow(
                "Soulseek credentials not configured",
            );
            expect(service.client).toBeNull();
        });

        it("connect initializes client state on successful login", async () => {
            allowClientCreation = true;
            const service = soulseekService as any;
            const connectClient = makeClient();
            mockCreateSoulseekClient.mockReturnValue(connectClient);
            mockLoginSoulseekClient.mockImplementationOnce(async (client) => {
                expect(client.on).toHaveBeenCalledWith(
                    "server-error",
                    expect.any(Function),
                );
                expect(client.on).toHaveBeenCalledWith(
                    "server-disconnect",
                    expect.any(Function),
                );
                expect(service.client).toBeNull();
            });

            await expect(soulseekService.connect()).resolves.toBeUndefined();
            expect(service.client).toBe(connectClient);
            expect(service.connectedAt).toBeInstanceOf(Date);
            expect(service.consecutiveEmptySearches).toBe(0);
            expect(mockLoginSoulseekClient).toHaveBeenCalledWith(
                connectClient,
                "test-user",
                "test-pass",
                expect.objectContaining({ signal: expect.any(AbortSignal) }),
            );

            connectClient.emit(
                "server-error",
                new Error("socket path /srv/music/private"),
            );

            expect(JSON.stringify(mockSessionLog.mock.calls)).not.toContain(
                "/srv/music/private",
            );
            expect(mockSessionLog).toHaveBeenCalledWith(
                "SOULSEEK",
                "Client connection error (detail in server log)",
                "ERROR",
            );
            expect(mockLogError).toHaveBeenCalledWith(
                "Soulseek client connection error",
                { phase: "connection" },
            );
        });

        it("connect leaves the client null when login fails", async () => {
            allowClientCreation = true;
            const service = soulseekService as any;
            const connectClient = makeClient();
            const loginError = new Error("connection refused");
            mockCreateSoulseekClient.mockReturnValue(connectClient);
            mockLoginSoulseekClient.mockImplementationOnce(async (client) => {
                client.destroy();
                throw loginError;
            });

            await expect(soulseekService.connect()).rejects.toMatchObject({
                message: "Soulseek connection failed",
                cause: loginError,
            });
            expect(service.client).toBeNull();
            expect(connectClient.destroy).toHaveBeenCalledTimes(1);
            expect(JSON.stringify(mockSessionLog.mock.calls)).not.toContain(
                "connection refused",
            );
            expect(mockSessionLog).toHaveBeenCalledWith(
                "SOULSEEK",
                "Connection failed (detail in server log)",
                "ERROR",
            );
            expect(mockLogError).toHaveBeenCalledWith(
                "Soulseek connection failed",
                { phase: "login" },
            );
        });

        it("ensureConnected returns without reconnecting when already connected", async () => {
            const service = soulseekService as any;
            const connectSpy = jest
                .spyOn(service, "connect")
                .mockResolvedValue(undefined);
            service.client = { search: jest.fn(), download: jest.fn() };

            await expect(service.ensureConnected()).resolves.toBeUndefined();
            expect(connectSpy).not.toHaveBeenCalled();
        });

        it("ensureConnected refreshes a forced reconnect when requested", async () => {
            const service = soulseekService as any;
            const connectSpy = jest
                .spyOn(service, "connect")
                .mockResolvedValue(undefined);
            service.client = { search: jest.fn(), download: jest.fn() };

            await expect(
                service.ensureConnected(true),
            ).resolves.toBeUndefined();
            expect(connectSpy).toHaveBeenCalledTimes(1);
        });

        it("ensureConnected enforces cooldown after recent connection attempts", async () => {
            const service = soulseekService as any;

            service.lastConnectAttempt = Date.now();
            await expect(service.ensureConnected()).rejects.toThrow(
                "Connection cooldown - please wait before retrying",
            );

            service.lastConnectAttempt = 0;
            service.lastFailedAttempt = Date.now();
            await expect(service.ensureConnected()).rejects.toThrow(
                "Connection recently failed - please wait before retrying",
            );
        });

        it("returns the in-flight connection promise when a connection is already starting", async () => {
            const service = soulseekService as any;
            const connectSpy = jest
                .spyOn(service, "connect")
                .mockResolvedValue(undefined);
            const connectPromise = Promise.resolve();

            service.connectPromise = connectPromise;
            service.client = null;

            await expect(service.ensureConnected()).resolves.toBeUndefined();

            expect(connectSpy).not.toHaveBeenCalled();
        });

        it("force disconnect resets connection state and logs uptime", () => {
            const service = soulseekService as any;
            service.client = { search: jest.fn(), download: jest.fn() };
            service.connectedAt = new Date(Date.now() - 1_250);

            (soulseekService as any).forceDisconnect();

            expect(service.client).toBeNull();
            expect(service.lastConnectAttempt).toBe(0);
            expect(mockSessionLog).toHaveBeenCalledWith(
                "SOULSEEK",
                expect.stringContaining("Force disconnecting"),
                "WARN",
            );
        });

        it("force disconnect tears down the client before clearing connection state", () => {
            const service = soulseekService as any;
            const client = {
                search: jest.fn(),
                download: jest.fn(),
                destroy: jest.fn(() => {
                    expect(service.client).toBe(client);
                }),
                removeAllListeners: jest.fn(() => {
                    expect(service.client).toBe(client);
                }),
            };
            service.client = client;
            service.connectedAt = new Date();
            service.lastConnectAttempt = Date.now();

            service.forceDisconnect();

            expect(client.removeAllListeners).toHaveBeenCalledWith();
            expect(client.destroy).toHaveBeenCalledTimes(1);
            expect(service.client).toBeNull();
            expect(service.lastConnectAttempt).toBe(0);
            expect(service.connectedAt).toBeNull();
        });

        it("force disconnect safely resets state without teardown methods or a client", () => {
            const service = soulseekService as any;
            service.client = { search: jest.fn(), download: jest.fn() };
            service.connectedAt = new Date();
            service.lastConnectAttempt = Date.now();

            expect(() => service.forceDisconnect()).not.toThrow();
            expect(service.client).toBeNull();
            expect(service.lastConnectAttempt).toBe(0);
            expect(service.connectedAt).toBeNull();

            service.connectedAt = new Date();
            service.lastConnectAttempt = Date.now();

            expect(() => service.forceDisconnect()).not.toThrow();
            expect(service.client).toBeNull();
            expect(service.lastConnectAttempt).toBe(0);
            expect(service.connectedAt).toBeNull();
        });

        it("force disconnect resets state and warns when client teardown throws", () => {
            const service = soulseekService as any;
            service.client = {
                search: jest.fn(),
                download: jest.fn(),
                destroy: jest.fn(() => {
                    throw new Error("socket teardown failed");
                }),
                removeAllListeners: jest.fn(),
            };
            service.connectedAt = new Date();
            service.lastConnectAttempt = Date.now();

            expect(() => service.forceDisconnect()).not.toThrow();

            expect(service.client).toBeNull();
            expect(service.lastConnectAttempt).toBe(0);
            expect(service.connectedAt).toBeNull();
            expect(mockSessionLog).toHaveBeenCalledWith(
                "SOULSEEK",
                expect.stringContaining("Client teardown failed"),
                "WARN",
            );
        });

        it("connect uses a fresh client after force disconnect", async () => {
            allowClientCreation = true;
            const service = soulseekService as any;
            const oldClient = makeClient();
            const newClient = makeClient();
            service.client = oldClient;
            mockCreateSoulseekClient.mockReturnValue(newClient);

            service.forceDisconnect();
            await soulseekService.connect();

            expect(service.client).toBe(newClient);
            expect(oldClient.destroy).toHaveBeenCalledTimes(1);
        });

        it.each(["server-disconnect", "relogged"])(
            "%s from the current client tears down the session",
            async (event) => {
                allowClientCreation = true;
                const service = soulseekService as any;
                const client = makeClient();
                mockCreateSoulseekClient.mockReturnValue(client);
                await soulseekService.connect();

                client.emit(event, { reconnecting: false });

                expect(client.removeAllListeners).toHaveBeenCalledWith();
                expect(client.destroy).toHaveBeenCalledTimes(1);
                expect(service.client).toBeNull();
                expect(mockSessionLog).toHaveBeenCalledWith(
                    "SOULSEEK",
                    event === "relogged"
                        ? "Another client logged in with the same Soulseek account"
                        : "Soulseek server disconnected",
                    "WARN",
                );
            },
        );

        it.each(["server-disconnect", "relogged"])(
            "%s from a stale client is ignored",
            async (event) => {
                allowClientCreation = true;
                const service = soulseekService as any;
                const staleClient = makeClient();
                const currentClient = makeClient();
                mockCreateSoulseekClient.mockReturnValue(staleClient);
                await soulseekService.connect();
                service.client = currentClient;

                staleClient.emit(event, { reconnecting: false });

                expect(service.client).toBe(currentClient);
                expect(staleClient.destroy).not.toHaveBeenCalled();
            },
        );
    });

    it("registers a periodic failed-user cleanup interval and runs cleanup callback", () => {
        let cleanupCallback: (() => void) | undefined;
        const setIntervalSpy = jest
            .spyOn(global, "setInterval")
            .mockImplementation((callback: any, _intervalMs?: number) => {
                if (typeof callback === "function") {
                    cleanupCallback = callback as () => void;
                }
                return 0 as unknown as NodeJS.Timeout;
            }) as any;

        jest.resetModules();

        const { soulseekService: reloadedSoulseekService } =
            require("../soulseek") as typeof import("../soulseek");
        const service = reloadedSoulseekService as any;

        expect(setIntervalSpy).toHaveBeenCalledWith(
            expect.any(Function),
            5 * 60 * 1000,
        );

        service.failedUsers.set("stale-user", {
            failures: 1,
            lastFailure: new Date(Date.now() - 600_000),
        });
        service.failedUsers.set("active-user", {
            failures: 1,
            lastFailure: new Date(),
        });

        expect(cleanupCallback).toBeDefined();
        cleanupCallback?.();

        expect(service.failedUsers.has("stale-user")).toBe(false);
        expect(service.failedUsers.has("active-user")).toBe(true);
        expect(mockSessionLog).toHaveBeenCalledWith(
            "SOULSEEK",
            "Cleaned up 1 expired user failure records",
        );

        setIntervalSpy.mockRestore();
    });

    it("disconnect tears down the client before clearing it and logs state", () => {
        const service = soulseekService as any;
        const client = {
            search: jest.fn(),
            download: jest.fn(),
            destroy: jest.fn(() => {
                expect(service.client).toBe(client);
            }),
            removeAllListeners: jest.fn(() => {
                expect(service.client).toBe(client);
            }),
        };
        service.client = client;

        soulseekService.disconnect();

        expect(client.removeAllListeners).toHaveBeenCalledWith();
        expect(client.destroy).toHaveBeenCalledTimes(1);
        expect(service.client).toBeNull();
        expect(mockSessionLog).toHaveBeenCalledWith("SOULSEEK", "Disconnected");
    });

    it("disconnect clears the client and warns when teardown throws", () => {
        const service = soulseekService as any;
        service.client = {
            search: jest.fn(),
            download: jest.fn(),
            destroy: jest.fn(() => {
                throw new Error("socket teardown failed");
            }),
            removeAllListeners: jest.fn(),
        };

        expect(() => soulseekService.disconnect()).not.toThrow();

        expect(service.client).toBeNull();
        expect(mockSessionLog).toHaveBeenCalledWith(
            "SOULSEEK",
            expect.stringContaining("Client teardown failed"),
            "WARN",
        );
        expect(mockSessionLog).toHaveBeenCalledWith("SOULSEEK", "Disconnected");
    });

    it("still destroys the client when removing listeners throws", async () => {
        const client = await connectedSearch(jest.fn());
        client.removeAllListeners.mockImplementationOnce(() => {
            throw new Error("listener cleanup failed");
        });
        expect(() => soulseekService.disconnect()).not.toThrow();
        expect(client.destroy).toHaveBeenCalledTimes(1);
        expect(soulseekService.isConnected()).toBe(false);
    });

    it("disconnect safely clears clients without teardown methods or a client", () => {
        const service = soulseekService as any;
        service.client = { search: jest.fn(), download: jest.fn() };

        expect(() => soulseekService.disconnect()).not.toThrow();
        expect(service.client).toBeNull();

        expect(() => soulseekService.disconnect()).not.toThrow();
        expect(service.client).toBeNull();
    });

    it("normalizes track titles and keeps original when normalization removes too much", () => {
        const normalized = (soulseekService as any).normalizeTrackTitle(
            "Santa Claus Is Comin' to Town (Live at C.W. Post College, NY - Dec 1975)",
        );
        expect(normalized).toBe("Santa Claus Is Comin' to Town");

        const bracketNormalized = (soulseekService as any).normalizeTrackTitle(
            "Song / Name [Radio Edit]",
        );
        expect(bracketNormalized).toBe("Song Name");

        const fallback = (soulseekService as any).normalizeTrackTitle("(Live)");
        expect(fallback).toBe("(Live)");

        const nestedDescriptor = (soulseekService as any).normalizeTrackTitle(
            "Song ((Live) Cut)",
        );
        expect(nestedDescriptor).toBe("Song Cut)");

        const nestedLiteral = (soulseekService as any).normalizeTrackTitle(
            "Song ((Studio) Cut)",
        );
        expect(nestedLiteral).toBe("Song ((Studio) Cut)");
    });

    it.each([
        ["parenthetical", "("],
        ["bracket", "["],
    ])(
        "leaves 50,000 unmatched %s openers unchanged within the regression bound",
        (_case, openingDelimiter) => {
            const title = `Song ${openingDelimiter.repeat(50_000)}`;
            const startedAt = performance.now();

            const normalized = (soulseekService as any).normalizeTrackTitle(
                title,
            );

            expect(normalized).toBe(title);
            expect(performance.now() - startedAt).toBeLessThan(500);
        },
    );

    it("ranks results, filters blocked users, and removes low-score entries", () => {
        const service = soulseekService as any;
        service.failedUsers.set("blocked-user", {
            failures: 3,
            lastFailure: new Date(),
        });

        const ranked = service.rankAllResults(
            [
                makeSearchResult({
                    user: "blocked-user",
                    file: "/music/The Artist - Great Song.flac",
                    size: 20 * ONE_MB,
                    speed: 2_000_000,
                }),
                makeSearchResult({
                    user: "fast-user",
                    file: "/music/The Artist - Great Song.flac",
                    size: 20 * ONE_MB,
                    speed: 2_000_000,
                }),
                makeSearchResult({
                    user: "slow-user",
                    file: "/music/The Artist - Great Song.mp3",
                    bitrate: 320,
                    size: 6 * ONE_MB,
                    speed: 600_000,
                }),
                makeSearchResult({
                    user: "noise-user",
                    file: "/music/random.mp3",
                    bitrate: 128,
                    size: ONE_MB,
                    slots: false,
                    speed: 10_000,
                }),
            ],
            "The Artist",
            "01 - Great Song",
        ) as TrackMatch[];

        expect(ranked).toHaveLength(2);
        expect(ranked.map((match) => match.username)).toEqual([
            "fast-user",
            "slow-user",
        ]);
        expect(ranked.every((match) => match.score >= 20)).toBe(true);
    });

    it.each([
        ["track.flac", 0, "FLAC"],
        ["track.wav", 0, "WAV"],
        ["track.mp3", 320, "MP3 320"],
        ["track.mp3", 256, "MP3 256"],
        ["track.mp3", 192, "MP3 192"],
        ["track.mp3", 128, "MP3"],
        ["track.m4a", 0, "AAC"],
        ["track.aac", 0, "AAC"],
        ["track.ogg", 0, "OGG"],
        ["track.opus", 0, "OPUS"],
        ["track.FLAC", 0, "FLAC"],
        ["track.bin", 0, "Unknown"],
    ])(
        "returns quality %s for bitrate %s",
        (filename, bitrate, expectedQuality) => {
            expect(
                (soulseekService as any).getQualityFromFilename(
                    filename,
                    bitrate || undefined,
                ),
            ).toBe(expectedQuality);
        },
    );

    it("searchTrack returns ranked matches on successful results", async () => {
        const search = jest.fn().mockResolvedValue([
            makeRawSearchResult({
                user: "best-user",
                file: "/music/The Artist - The Song.flac",
                size: 20 * ONE_MB,
                speed: 2_000_000,
            }),
            makeRawSearchResult({
                user: "good-user",
                file: "/music/The Artist - The Song.mp3",
                size: 6 * ONE_MB,
                speed: 600_000,
                bitrate: 320,
            }),
            makeRawSearchResult({
                user: "text-user",
                file: "/music/not-a-track.txt",
            }),
        ]);

        jest.spyOn(soulseekService as any, "ensureConnected").mockResolvedValue(
            undefined,
        );
        (soulseekService as any).client = { search, download: jest.fn() };

        const result = await soulseekService.searchTrack(
            "The Artist",
            "The Song",
        );

        expect(search).toHaveBeenCalledWith({
            req: "The Artist The Song",
            timeout: 45000,
        });
        expect(result.found).toBe(true);
        expect(result.bestMatch?.username).toBe("best-user");
        expect(result.allMatches.map((match) => match.username)).toEqual([
            "best-user",
            "good-user",
        ]);
    });

    it("searchTrack returns no match on empty results", async () => {
        const search = jest.fn().mockResolvedValue([]);

        jest.spyOn(soulseekService as any, "ensureConnected").mockResolvedValue(
            undefined,
        );
        (soulseekService as any).client = { search, download: jest.fn() };

        await expect(
            soulseekService.searchTrack("Artist", "Missing Song"),
        ).resolves.toEqual({
            found: false,
            bestMatch: null,
            allMatches: [],
        });
    });

    it("searchTrack returns no match on search rejection", async () => {
        const search = jest.fn().mockRejectedValue(new Error("Timed out"));

        jest.spyOn(soulseekService as any, "ensureConnected").mockResolvedValue(
            undefined,
        );
        (soulseekService as any).client = { search, download: jest.fn() };

        await expect(
            soulseekService.searchTrack("Artist", "Any Song"),
        ).resolves.toEqual({
            found: false,
            bestMatch: null,
            allMatches: [],
        });
        expect(JSON.stringify(mockSessionLog.mock.calls)).not.toContain(
            "Timed out",
        );
        expect(mockLogError).toHaveBeenCalledWith(
            "Soulseek search failed",
            expect.objectContaining({
                error: expect.any(Error),
                searchId: 1,
            }),
        );
    });

    it("searchTrack handles synchronous search API failures", async () => {
        const service = soulseekService as any;
        jest.spyOn(service, "ensureConnected").mockResolvedValueOnce(undefined);
        service.client = {
            search: jest.fn(() => {
                throw new Error("Search API sync failure");
            }),
            download: jest.fn(),
        };

        await expect(
            soulseekService.searchTrack("Artist", "Any Song"),
        ).resolves.toEqual({
            found: false,
            bestMatch: null,
            allMatches: [],
        });
        expect(JSON.stringify(mockSessionLog.mock.calls)).not.toContain(
            "Search API sync failure",
        );
        expect(mockLogError).toHaveBeenCalledWith(
            "Soulseek search failed",
            expect.objectContaining({
                error: expect.any(Error),
                searchId: 1,
            }),
        );
    });

    it("searchTrack ignores non-audio results", async () => {
        const search = jest.fn().mockResolvedValue([
            makeRawSearchResult({
                user: "bad-user",
                file: "/music/not-a-track.txt",
                size: ONE_MB,
                slots: true,
                bitrate: 320,
                speed: 100_000,
            }),
        ]);

        jest.spyOn(soulseekService as any, "ensureConnected").mockResolvedValue(
            undefined,
        );
        (soulseekService as any).client = { search, download: jest.fn() };

        await expect(
            soulseekService.searchTrack("Artist", "Song"),
        ).resolves.toEqual({
            found: false,
            bestMatch: null,
            allMatches: [],
        });
    });

    it("searchTrack drops low-scoring ranked matches", async () => {
        const search = jest.fn().mockResolvedValue([
            makeRawSearchResult({
                user: "low-score",
                file: "/music/random-song.mp3",
                bitrate: 128,
                slots: false,
                speed: 0,
                size: 100,
            }),
        ]);

        jest.spyOn(soulseekService as any, "ensureConnected").mockResolvedValue(
            undefined,
        );
        (soulseekService as any).client = { search, download: jest.fn() };

        await expect(
            soulseekService.searchTrack("Completely", "Different"),
        ).resolves.toEqual({
            found: false,
            bestMatch: null,
            allMatches: [],
        });
    });

    it("searchTrack treats null results as no matches", async () => {
        jest.spyOn(soulseekService as any, "ensureConnected").mockResolvedValue(
            undefined,
        );
        (soulseekService as any).client = {
            search: jest.fn().mockResolvedValue(null),
            download: jest.fn(),
        };

        await expect(
            soulseekService.searchTrack("Artist", "Song"),
        ).resolves.toEqual({
            found: false,
            bestMatch: null,
            allMatches: [],
        });
    });

    async function connectedSearch(search: jest.Mock) {
        allowClientCreation = true;
        const client = makeClient({ search });
        mockCreateSoulseekClient.mockReturnValue(client);
        await soulseekService.connect();
        return client;
    }

    it.each(["empty", "error"])(
        "keeps the UI window on one %s retry",
        async (failure) => {
            const search = jest.fn().mockResolvedValue([]);
            const client = await connectedSearch(search);
            const retry = makeClient({ search });
            mockCreateSoulseekClient.mockReturnValue(retry);
            const uiSearch = () =>
                soulseekService.searchTrack("Artist", "", false, 15000);
            await uiSearch();
            if (failure === "empty") await uiSearch();
            else search.mockRejectedValueOnce(new Error("offline"));
            search.mockClear();

            await expect(uiSearch()).resolves.toMatchObject({ found: false });

            expect(client.destroy).toHaveBeenCalledTimes(1);
            expect(search.mock.calls.map(([call]) => call.timeout)).toEqual([
                15000, 15000,
            ]);
            expect(retry.destroy).not.toHaveBeenCalled();
        },
    );

    it("discards late matches from a disconnected session", async () => {
        const search = jest.fn(async () => {
            soulseekService.disconnect();
            return [makeRawSearchResult()];
        });
        await connectedSearch(search);
        await expect(
            soulseekService.searchTrack("Artist", "Track"),
        ).resolves.toMatchObject({
            found: false,
            allMatches: [],
        });
        expect(search).toHaveBeenCalledTimes(1);
    });

    it("keeps a replacement session when the previous search reports a late failure", async () => {
        const search = jest.fn().mockResolvedValue([]);
        await connectedSearch(search);
        const replacement = makeClient({
            search: jest.fn().mockRejectedValue(new Error("new search")),
        });
        await soulseekService.searchTrack("Artist", "First");
        search.mockImplementationOnce(async () => {
            soulseekService.disconnect();
            mockCreateSoulseekClient.mockReturnValue(replacement);
            await soulseekService.connect();
            throw new Error("late search");
        });
        await soulseekService.searchTrack("Artist", "Second");
        await soulseekService.searchTrack("Artist", "Third");
        expect(replacement.destroy).not.toHaveBeenCalled();
        expect(replacement.search).toHaveBeenCalledTimes(1);
    });

    it.each(["disconnect", "relogged"])(
        "keeps retries on a new session while an old search settles after %s",
        async (event) => {
            let release!: () => void;
            const pending = new Promise<void>((resolve) => {
                release = resolve;
            });
            let started!: () => void;
            const searching = new Promise<void>((resolve) => {
                started = resolve;
            });
            const old = await connectedSearch(
                jest.fn(async () => {
                    started();
                    await pending;
                    return [];
                }),
            );
            const stale = soulseekService.searchTrack("Artist", "Old");
            try {
                await searching;
                if (event === "disconnect") soulseekService.disconnect();
                else old.emit(event);
                const search = jest
                    .fn()
                    .mockRejectedValue(new Error("offline"));
                const current = await connectedSearch(search);
                const retry = makeClient();
                mockCreateSoulseekClient.mockReturnValue(retry);
                await soulseekService.searchTrack(
                    "Artist",
                    "First",
                    false,
                    15000,
                );
                await soulseekService.searchTrack(
                    "Artist",
                    "Second",
                    false,
                    15000,
                );
                expect(current.destroy).toHaveBeenCalledTimes(1);
                expect(retry.search).toHaveBeenCalledTimes(1);
            } finally {
                release();
                await expect(stale).resolves.toMatchObject({ found: false });
            }
        },
    );

    it("does not charge an old transfer to a replacement session", async () => {
        const client = await connectedSearch(jest.fn());
        let release!: () => void;
        const pending = new Promise<void>((resolve) => {
            release = resolve;
        });
        let started!: () => void;
        const downloading = new Promise<void>((resolve) => {
            started = resolve;
        });
        client.download.mockImplementationOnce(() => {
            started();
            return pending;
        });
        mockStat.mockResolvedValueOnce({ size: 400 });
        const old = soulseekService.downloadTrack(
            makeTrackMatch(),
            "/music/test.mp3",
        );
        try {
            await downloading;
            soulseekService.disconnect();
            const current = await connectedSearch(
                jest.fn().mockRejectedValue(new Error("offline")),
            );
            const retry = makeClient();
            mockCreateSoulseekClient.mockReturnValue(retry);
            await soulseekService.searchTrack("Artist", "First");
            await soulseekService.searchTrack("Artist", "Second");
            expect(current.destroy).toHaveBeenCalledTimes(1);
            expect(retry.search).toHaveBeenCalledTimes(1);
        } finally {
            release();
            await old;
        }
    });

    it("never reconnects under another active search", async () => {
        const search = jest.fn().mockResolvedValue([]);
        const client = await connectedSearch(search);
        await soulseekService.searchTrack("Artist", "First");
        await soulseekService.searchTrack("Artist", "Second");
        let release!: (items: unknown[]) => void;
        const waiting = new Promise<unknown[]>((resolve) => {
            release = resolve;
        });
        search.mockReturnValueOnce(waiting);
        const outstanding = soulseekService.searchTrack("Artist", "Track");
        try {
            await soulseekService.searchTrack("Artist", "Third");
        } finally {
            release([makeRawSearchResult()]);
        }
        await expect(outstanding).resolves.toMatchObject({ found: true });
        expect(client.destroy).not.toHaveBeenCalled();
        expect(search).toHaveBeenCalledTimes(4);
    });

    it("never reconnects under an active download", async () => {
        const search = jest.fn().mockResolvedValue([]);
        const client = await connectedSearch(search);
        let release!: () => void;
        const waiting = new Promise<void>((resolve) => {
            release = resolve;
        });
        client.download.mockReturnValueOnce(waiting);
        mockStat.mockResolvedValueOnce({ size: 1000 });
        const transfer = soulseekService.downloadTrack(
            makeTrackMatch(),
            "/music/test.mp3",
        );
        try {
            await soulseekService.searchTrack("Artist", "First");
            await soulseekService.searchTrack("Artist", "Second");
            await soulseekService.searchTrack("Artist", "Third");
        } finally {
            release();
        }
        await expect(transfer).resolves.toEqual({ success: true });
        expect(client.destroy).not.toHaveBeenCalled();
        expect(search).toHaveBeenCalledTimes(3);
    });

    it.each([0, -1, 0.5, 45_001, Infinity, NaN])(
        "rejects invalid collection window %s before connecting",
        async (timeout) => {
            await expect(
                soulseekService.searchTrack("Artist", "Track", false, timeout),
            ).rejects.toThrow(RangeError);
            expect(mockGetSystemSettings).not.toHaveBeenCalled();
        },
    );

    it("searchTrack retries when empty results exceed the consecutive-empty threshold", async () => {
        const service = soulseekService as any;
        const search = jest
            .fn()
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([
                makeRawSearchResult({
                    user: "retry-user",
                    file: "/music/The Artist - The Song.mp3",
                    size: 6 * ONE_MB,
                    bitrate: 320,
                    speed: 600_000,
                    slots: true,
                }),
            ]);

        jest.spyOn(service, "ensureConnected").mockImplementation(async () => {
            if (!service.client) {
                service.client = { search, download: jest.fn() };
            }
        });
        service.client = { search, download: jest.fn() };
        service.consecutiveEmptySearches = 2;

        const result = await soulseekService.searchTrack(
            "The Artist",
            "The Song",
        );

        expect(search).toHaveBeenCalledTimes(2);
        expect(result.found).toBe(true);
        expect(result.bestMatch?.username).toBe("retry-user");
    });

    it("searchTrack retries after repeated search errors", async () => {
        const service = soulseekService as any;
        const search = jest
            .fn()
            .mockRejectedValueOnce(new Error("Timed out"))
            .mockResolvedValueOnce([
                makeRawSearchResult({
                    user: "retry-user",
                    file: "/music/The Artist - The Song.mp3",
                    size: 6 * ONE_MB,
                    bitrate: 320,
                    speed: 600_000,
                    slots: true,
                }),
            ]);

        jest.spyOn(service, "ensureConnected").mockImplementation(async () => {
            if (!service.client) {
                service.client = { search, download: jest.fn() };
            }
        });
        service.client = { search, download: jest.fn() };
        service.consecutiveEmptySearches = 2;

        const result = await soulseekService.searchTrack(
            "The Artist",
            "The Song",
        );

        expect(search).toHaveBeenCalledTimes(2);
        expect(result.found).toBe(true);
        expect(result.bestMatch?.username).toBe("retry-user");
    });

    it("searchTrack returns no match without retrying when ranking throws", async () => {
        const service = soulseekService as any;
        const search = jest.fn().mockResolvedValue([
            makeRawSearchResult({
                file: "/music/Artist - Song.mp3",
            }),
        ]);
        jest.spyOn(service, "ensureConnected").mockResolvedValue(undefined);
        const failureSpy = jest.spyOn(service, "handleSearchFailure");
        jest.spyOn(service, "rankAllResults").mockImplementation(() => {
            throw new Error("ranking failed");
        });
        service.client = { search, download: jest.fn() };

        await expect(
            soulseekService.searchTrack("Artist", "Song"),
        ).resolves.toEqual({
            found: false,
            bestMatch: null,
            allMatches: [],
        });

        expect(search).toHaveBeenCalledTimes(1);
        expect(failureSpy).not.toHaveBeenCalled();
        expect(mockLogError).toHaveBeenCalledWith(
            "Soulseek search result handling failed",
            expect.objectContaining({
                error: expect.any(Error),
                searchId: 1,
            }),
        );
    });

    it("downloadBestMatch retries next candidates until one succeeds", async () => {
        const first = makeTrackMatch({
            username: "first-user",
            filename: "Bad?.mp3",
            fullPath: "/remote/Bad?.mp3",
        });
        const second = makeTrackMatch({
            username: "second-user",
            filename: "Good*.flac",
            fullPath: "/remote/Good*.flac",
            quality: "FLAC",
        });

        const downloadTrackSpy = jest
            .spyOn(soulseekService, "downloadTrack")
            .mockResolvedValueOnce({ success: false, error: "timeout" })
            .mockResolvedValueOnce({ success: true });

        const result = await soulseekService.downloadBestMatch(
            "Artist/One",
            "Track",
            "Album:One",
            [first, second],
            "/library",
        );
        const firstDestination = expectedDownloadDestination(
            "/library",
            "Artist_One",
            "Album_One",
            "Bad_.mp3",
        );
        const secondDestination = expectedDownloadDestination(
            "/library",
            "Artist_One",
            "Album_One",
            "Good_.flac",
        );

        expect(downloadTrackSpy).toHaveBeenCalledTimes(2);
        expect(downloadTrackSpy).toHaveBeenNthCalledWith(
            1,
            first,
            firstDestination.finalPath,
            0,
            firstDestination.tempPath,
        );
        expect(downloadTrackSpy).toHaveBeenNthCalledWith(
            2,
            second,
            secondDestination.finalPath,
            0,
            secondDestination.tempPath,
        );
        expect(result).toEqual({
            success: true,
            filePath: secondDestination.finalPath,
        });
    });

    it("downloadBestMatch fails fast when no matches are provided", async () => {
        await expect(
            soulseekService.downloadBestMatch(
                "Artist",
                "Track",
                "Album",
                [],
                "/library",
            ),
        ).resolves.toEqual({
            success: false,
            error: "No matches provided",
        });
    });

    it.each([
        ["empty artist", "   ", "Album", "Track.mp3"],
        ["empty album", "Artist", "", "Track.mp3"],
        ["empty filename", "Artist", "Album", "   "],
        ["dot artist", "..", "Album", "Track.mp3"],
        ["dot album", "Artist", ".", "Track.mp3"],
        ["dot filename", "Artist", "Album", ".."],
    ])(
        "downloadBestMatch rejects an %s destination component",
        async (_description, artist, album, filename) => {
            const downloadTrackSpy = jest.spyOn(
                soulseekService,
                "downloadTrack",
            );

            await expect(
                soulseekService.downloadBestMatch(
                    artist,
                    "Track",
                    album,
                    [makeTrackMatch({ filename })],
                    "/library",
                ),
            ).resolves.toEqual({
                success: false,
                error: "Invalid download destination",
            });
            expect(downloadTrackSpy).not.toHaveBeenCalled();
        },
    );

    it.each([
        [1, 11],
        [100_001, 1],
    ])(
        "rejects %i tracks at concurrency %i before any search",
        async (size, concurrency) => {
            const track = { artist: "Artist", title: "Song", album: "Album" };
            const tracks = new Array<typeof track>(size);
            tracks[0] = track;
            const search = jest
                .spyOn(soulseekService, "searchTrack")
                .mockResolvedValue({
                    found: false,
                    bestMatch: null,
                    allMatches: [],
                });
            await expect(
                soulseekService.searchAndDownloadBatch(
                    tracks,
                    "/music",
                    concurrency,
                ),
            ).rejects.toBeInstanceOf(RangeError);
            expect(search).not.toHaveBeenCalled();
        },
    );

    it("keeps the other searches when one track rejects", async () => {
        const match = makeTrackMatch();
        jest.spyOn(soulseekService, "searchTrack")
            .mockRejectedValueOnce(new Error("private provider detail"))
            .mockResolvedValueOnce({
                found: true,
                bestMatch: match,
                allMatches: [match],
            });
        jest.spyOn(soulseekService, "downloadTrack").mockResolvedValue({
            success: true,
        });
        const tracks = ["A", "A Live"].map((title) => ({
            artist: "Artist",
            title,
            album: "Album",
        }));
        const file = expectedDownloadDestination(
            "/music",
            "Artist",
            "Album",
            "Track.mp3",
        ).finalPath;
        const error = "Artist - A: Soulseek search failed";

        await expect(
            soulseekService.searchAndDownloadBatch(tracks, "/music"),
        ).resolves.toEqual({
            successful: 1,
            failed: 1,
            files: [file],
            errors: [error],
            outcomes: [
                { success: false, error },
                { success: true, file },
            ],
        });
    });

    function retryTrackSearch() {
        const first = makeTrackMatch({
            username: "first-user",
            filename: "Retry?.flac",
            fullPath: "/remote/Retry?.flac",
            quality: "FLAC",
        });
        const second = makeTrackMatch({
            username: "second-user",
            filename: "Recovered*.flac",
            fullPath: "/remote/Recovered*.flac",
            quality: "FLAC",
        });

        const searchTrackSpy = jest
            .spyOn(soulseekService, "searchTrack")
            .mockImplementation(
                async (
                    artistName: string,
                    trackTitle: string,
                ): Promise<SearchTrackResult> => {
                    if (
                        artistName === "Artist/One" &&
                        trackTitle === "Retry Track"
                    ) {
                        return {
                            found: true,
                            bestMatch: first,
                            allMatches: [first, second],
                        };
                    }
                    return {
                        found: false,
                        bestMatch: null,
                        allMatches: [],
                    };
                },
            );

        return { first, second, searchTrackSpy };
    }

    function retryDestination(filename: string) {
        return expectedDownloadDestination(
            "/music",
            "Artist_One",
            "Album_One",
            filename,
        );
    }

    it("searchAndDownloadBatch retries per-track and returns mixed outcomes", async () => {
        const { first, second, searchTrackSpy } = retryTrackSearch();
        const downloadTrackSpy = jest
            .spyOn(soulseekService, "downloadTrack")
            .mockResolvedValueOnce({ success: false, error: "timeout" })
            .mockResolvedValueOnce({ success: true });

        const result = await soulseekService.searchAndDownloadBatch(
            [
                {
                    artist: "Artist/One",
                    title: "Retry Track",
                    album: "Album:One",
                },
                {
                    artist: "Artist Two",
                    title: "Missing Track",
                    album: "Album Two",
                },
            ],
            "/music",
            1,
            2,
        );
        const firstDestination = retryDestination("Retry_.flac");
        const secondDestination = retryDestination("Recovered_.flac");
        const error = "Artist Two - Missing Track: No match found on Soulseek";
        expect(searchTrackSpy).toHaveBeenCalledTimes(2);
        expect(downloadTrackSpy).toHaveBeenCalledTimes(2);
        expect(downloadTrackSpy).toHaveBeenNthCalledWith(
            1,
            first,
            firstDestination.finalPath,
            0,
            firstDestination.tempPath,
        );
        expect(downloadTrackSpy).toHaveBeenNthCalledWith(
            2,
            second,
            secondDestination.finalPath,
            1,
            secondDestination.tempPath,
        );
        expect(result).toEqual({
            successful: 1,
            failed: 1,
            files: [secondDestination.finalPath],
            errors: [error],
            outcomes: [
                { success: true, file: secondDestination.finalPath },
                { success: false, error },
            ],
        });
    });

    it("retries a failed coherent-folder track through the next per-track peer", async () => {
        const openingFolderMatch = makeTrackMatch({
            username: "album-peer",
            filename: "01 - Opening.flac",
            fullPath: "Music/Artist/Artist - Album/01 - Opening.flac",
            quality: "FLAC",
            slots: true,
            speed: 1_500_000,
        });
        const middleFolderMatch = makeTrackMatch({
            username: "album-peer",
            filename: "02 - Middle.flac",
            fullPath: "Music/Artist/Artist - Album/02 - Middle.flac",
            quality: "FLAC",
            slots: true,
            speed: 1_500_000,
        });
        const nextPeer = makeTrackMatch({
            username: "next-peer",
            filename: "01 - Opening.flac",
            fullPath: "Music/Elsewhere/01 - Opening.flac",
            quality: "FLAC",
        });
        jest.spyOn(soulseekService, "searchTrack").mockImplementation(
            async (_artist, title) => {
                const allMatches =
                    title === "Opening"
                        ? [openingFolderMatch, nextPeer]
                        : [middleFolderMatch];
                return {
                    found: true,
                    bestMatch: allMatches[0],
                    allMatches,
                };
            },
        );
        const downloadTrackSpy = jest
            .spyOn(soulseekService, "downloadTrack")
            .mockImplementation(async (match) =>
                match === openingFolderMatch
                    ? {
                          success: false,
                          error: "folder file failed verification",
                      }
                    : { success: true },
            );

        const result = await soulseekService.searchAndDownloadBatch(
            [
                { artist: "Artist", title: "Opening", album: "Album" },
                { artist: "Artist", title: "Middle", album: "Album" },
            ],
            "/music",
            1,
        );

        expect(result).toMatchObject({ successful: 2, failed: 0, errors: [] });
        expect(downloadTrackSpy).toHaveBeenCalledWith(
            nextPeer,
            expect.stringContaining("01 - Opening.flac"),
            1,
            expect.stringContaining("01 - Opening.flac.part"),
        );
        expect(mockRecordSoulseekAlbumFolderDecision).toHaveBeenCalledWith(
            "folder_selected",
            expect.any(Number),
        );
        expect(mockLogDebug).toHaveBeenCalledWith(
            "Album folder selection decision",
            expect.objectContaining({
                username: "album-peer",
                folderName: "Artist - Album",
                candidateCount: 2,
            }),
        );
        expect(mockLogDebug.mock.calls.at(-1)?.[1]).not.toHaveProperty(
            "folderPath",
        );
    });

    it("searchAndDownloadBatch aggregates all attempts for a track before reporting failure", async () => {
        const primary = makeTrackMatch({
            username: "batch-primary",
            filename: "batch-primary.flac",
            fullPath: "/remote/batch-primary.flac",
            quality: "FLAC",
        });
        const fallback = makeTrackMatch({
            username: "batch-fallback",
            filename: "batch-fallback.flac",
            fullPath: "/remote/batch-fallback.flac",
            quality: "FLAC",
        });

        jest.spyOn(soulseekService, "searchTrack").mockResolvedValue({
            found: true,
            bestMatch: primary,
            allMatches: [primary, fallback],
        });

        jest.spyOn(soulseekService, "downloadTrack")
            .mockResolvedValueOnce({ success: false, error: "timeout" })
            .mockResolvedValueOnce({ success: false, error: "user offline" });

        const result = await soulseekService.searchAndDownloadBatch(
            [{ artist: "Artist", title: "Track", album: "Album" }],
            "/music",
            1,
        );

        expect(result).toEqual({
            successful: 0,
            failed: 1,
            files: [],
            errors: [
                "Artist - Track: batch-primary: timeout; batch-fallback: user offline",
            ],
            outcomes: [
                {
                    success: false,
                    error: "Artist - Track: batch-primary: timeout; batch-fallback: user offline",
                },
            ],
        });
    });

    it("searchAndDownloadBatch rejects invalid destination components without downloading", async () => {
        const match = makeTrackMatch({ filename: "Track.mp3" });
        jest.spyOn(soulseekService, "searchTrack").mockResolvedValue({
            found: true,
            bestMatch: match,
            allMatches: [match],
        });
        const downloadTrackSpy = jest.spyOn(soulseekService, "downloadTrack");

        await expect(
            soulseekService.searchAndDownloadBatch(
                [{ artist: "Artist", title: "Track", album: ".." }],
                "/music",
                1,
            ),
        ).resolves.toEqual({
            successful: 0,
            failed: 1,
            files: [],
            errors: ["Artist - Track: Invalid download destination"],
            outcomes: [
                {
                    success: false,
                    error: "Artist - Track: Invalid download destination",
                },
            ],
        });
        expect(downloadTrackSpy).not.toHaveBeenCalled();
    });

    it("searchAndDownloadBatch counts no-match failures and download failures together", async () => {
        const match = makeTrackMatch({
            username: "batch-user",
            filename: "ok.flac",
            fullPath: "/remote/ok.flac",
            quality: "FLAC",
        });

        jest.spyOn(soulseekService, "searchTrack")
            .mockResolvedValueOnce({
                found: false,
                bestMatch: null,
                allMatches: [],
            })
            .mockResolvedValueOnce({
                found: true,
                bestMatch: match,
                allMatches: [match],
            });

        jest.spyOn(soulseekService, "downloadTrack").mockResolvedValue({
            success: false,
            error: "timeout",
        });

        const result = await soulseekService.searchAndDownloadBatch(
            [
                {
                    artist: "Ghost Artist",
                    title: "Missing",
                    album: "Ghost Album",
                },
                {
                    artist: "Fallback Artist",
                    title: "Slow Song",
                    album: "Fallback Album",
                },
            ],
            "/music",
            1,
        );

        const errors = [
            "Ghost Artist - Missing: No match found on Soulseek",
            "Fallback Artist - Slow Song: batch-user: timeout",
        ];
        expect(result).toEqual({
            successful: 0,
            failed: 2,
            files: [],
            errors,
            outcomes: errors.map((error) => ({ success: false, error })),
        });
    });

    it("searchAndDownload returns no match when search returns nothing", async () => {
        jest.spyOn(soulseekService, "searchTrack").mockResolvedValueOnce({
            found: false,
            bestMatch: null,
            allMatches: [],
        });

        await expect(
            soulseekService.searchAndDownload(
                "Artist",
                "Track",
                "Album",
                "/music",
            ),
        ).resolves.toEqual({
            success: false,
            error: "No suitable match found",
        });
    });

    it("searchAndDownload rejects invalid destination components without downloading", async () => {
        const match = makeTrackMatch({ filename: "Track.mp3" });
        jest.spyOn(soulseekService, "searchTrack").mockResolvedValue({
            found: true,
            bestMatch: match,
            allMatches: [match],
        });
        const downloadTrackSpy = jest.spyOn(soulseekService, "downloadTrack");

        await expect(
            soulseekService.searchAndDownload("..", "Track", "Album", "/music"),
        ).resolves.toEqual({
            success: false,
            error: "Invalid download destination",
        });
        expect(downloadTrackSpy).not.toHaveBeenCalled();
    });

    it("searchAndDownload aggregates all failed attempt errors", async () => {
        const primary = makeTrackMatch({
            username: "primary-user",
            filename: "primary.flac",
            fullPath: "/remote/primary.flac",
        });
        const fallback = makeTrackMatch({
            username: "fallback-user",
            filename: "fallback.flac",
            fullPath: "/remote/fallback.flac",
        });

        jest.spyOn(soulseekService, "searchTrack").mockResolvedValue({
            found: true,
            bestMatch: primary,
            allMatches: [primary, fallback],
        });
        const downloadTrackSpy = jest
            .spyOn(soulseekService, "downloadTrack")
            .mockResolvedValueOnce({ success: false, error: "timeout" })
            .mockResolvedValueOnce({ success: false, error: "user offline" });

        const result = await soulseekService.searchAndDownload(
            "Edge Artist",
            "Edge Song",
            "Edge Album",
            "/music",
        );

        expect(downloadTrackSpy).toHaveBeenCalledTimes(2);
        expect(result).toEqual({
            success: false,
            error: "All 2 attempts failed: primary-user: timeout; fallback-user: user offline",
        });
        expect(JSON.stringify(mockSessionLog.mock.calls)).not.toContain(
            "user offline",
        );
        expect(mockSessionLog).toHaveBeenCalledWith(
            "SOULSEEK",
            "Attempt 2 failed, trying next user (detail in server log)",
            "WARN",
        );
    });

    it("searchAndDownload retries secondary matches and succeeds on later attempt", async () => {
        const first = makeTrackMatch({
            username: "first-user",
            filename: "Retry?.flac",
            fullPath: "/remote/Retry?.flac",
            quality: "FLAC",
        });
        const second = makeTrackMatch({
            username: "second-user",
            filename: "Recovered*.flac",
            fullPath: "/remote/Recovered*.flac",
            quality: "FLAC",
        });

        jest.spyOn(soulseekService, "searchTrack").mockResolvedValue({
            found: true,
            bestMatch: first,
            allMatches: [first, second],
        });
        const downloadTrackSpy = jest
            .spyOn(soulseekService, "downloadTrack")
            .mockResolvedValueOnce({ success: false, error: "timeout" })
            .mockResolvedValueOnce({ success: true });

        const result = await soulseekService.searchAndDownload(
            "Artist/One",
            "Song",
            "Album:One",
            "/music",
        );
        const firstDestination = expectedDownloadDestination(
            "/music",
            "Artist_One",
            "Album_One",
            "Retry_.flac",
        );
        const secondDestination = expectedDownloadDestination(
            "/music",
            "Artist_One",
            "Album_One",
            "Recovered_.flac",
        );

        expect(downloadTrackSpy).toHaveBeenCalledTimes(2);
        expect(downloadTrackSpy).toHaveBeenNthCalledWith(
            1,
            first,
            firstDestination.finalPath,
            0,
            firstDestination.tempPath,
        );
        expect(downloadTrackSpy).toHaveBeenNthCalledWith(
            2,
            second,
            secondDestination.finalPath,
            0,
            secondDestination.tempPath,
        );
        expect(result).toEqual({
            success: true,
            filePath: secondDestination.finalPath,
        });
    });

    describe("downloadTrack", () => {
        it("returns connection error when ensureConnected rejects", async () => {
            jest.spyOn(
                soulseekService as any,
                "ensureConnected",
            ).mockRejectedValueOnce(new Error("Connection cooldown"));

            const result = await soulseekService.downloadTrack(
                makeTrackMatch(),
                "/music/out.flac",
            );

            expect(result).toEqual({
                success: false,
                error: "Connection cooldown",
            });
            expect((soulseekService as any).activeDownloads).toBe(0);
        });

        it("returns not connected when client is still null after ensureConnected", async () => {
            jest.spyOn(
                soulseekService as any,
                "ensureConnected",
            ).mockResolvedValueOnce(undefined);
            (soulseekService as any).client = null;

            const result = await soulseekService.downloadTrack(
                makeTrackMatch(),
                "/music/out.flac",
            );

            expect(result).toEqual({ success: false, error: "Not connected" });
            expect((soulseekService as any).activeDownloads).toBe(0);
        });

        it("returns directory creation error when mkdir fails", async () => {
            jest.spyOn(
                soulseekService as any,
                "ensureConnected",
            ).mockResolvedValueOnce(undefined);
            (soulseekService as any).client = {
                search: jest.fn(),
                download: jest.fn(),
            };
            mockMkdir.mockRejectedValueOnce(
                new Error("EACCES: denied /music/folder"),
            );

            const result = await soulseekService.downloadTrack(
                makeTrackMatch(),
                "/music/folder/out.flac",
            );

            expect(result).toEqual({
                success: false,
                error: "Cannot create destination directory: EACCES: denied /music/folder",
            });
            expect(JSON.stringify(mockSessionLog.mock.calls)).not.toContain(
                "/music/folder",
            );
            expect(mockSessionLog).toHaveBeenCalledWith(
                "SOULSEEK",
                "Failed to create directory (detail in server log)",
                "ERROR",
            );
            expect(mockLogError).toHaveBeenCalledWith(
                "Failed to create Soulseek destination directory",
                expect.objectContaining({
                    destDir: "/music/folder",
                    error: expect.any(Error),
                }),
            );
        });

        it("times out download attempts and records cleanup for partial files", async () => {
            jest.useFakeTimers();
            let rejectDownload: ((error: Error) => void) | undefined;
            const pendingDownload = new Promise((_resolve, reject) => {
                rejectDownload = reject;
            });
            const download = jest.fn().mockReturnValue(pendingDownload);
            jest.spyOn(
                soulseekService as any,
                "ensureConnected",
            ).mockResolvedValueOnce(undefined);
            (soulseekService as any).client = {
                search: jest.fn(),
                download,
            };
            mockRm.mockResolvedValue(undefined);

            const promise = soulseekService.downloadTrack(
                makeTrackMatch({ username: "timeout-user" }),
                "/music/timeout.flac",
            );

            await jest.advanceTimersByTimeAsync(60000);
            const result = await promise;

            expect(result).toEqual({
                success: false,
                error: "Download timed out",
            });
            expect(mockRm).toHaveBeenCalledWith("/music/timeout.flac.part", {
                force: true,
            });
            expect(
                (soulseekService as any).failedUsers.get("timeout-user"),
            ).toEqual(expect.objectContaining({ failures: 1 }));
            const signal = download.mock.calls[0][0].signal as AbortSignal;
            expect(signal.aborted).toBe(true);
            expect((soulseekService as any).activeDownloads).toBe(0);

            const failureLogCount = mockLogError.mock.calls.length;
            rejectDownload?.(new Error("late rejection"));
            await Promise.resolve();
            await Promise.resolve();
            expect((soulseekService as any).activeDownloads).toBe(0);
            expect(mockLogError).toHaveBeenCalledTimes(failureLogCount);
            expect(
                (soulseekService as any).failedUsers.get("timeout-user"),
            ).toEqual(expect.objectContaining({ failures: 1 }));
            jest.useRealTimers();
        });

        it("records only download rejection categories that require skipping the user", async () => {
            jest.spyOn(
                soulseekService as any,
                "ensureConnected",
            ).mockResolvedValue(undefined);
            const download = jest
                .fn()
                .mockRejectedValueOnce(
                    new Error("Cannot connect to offline-user"),
                )
                .mockRejectedValueOnce(new Error("Unexpected failure"));
            (soulseekService as any).client = {
                search: jest.fn(),
                download,
            };

            const skippedResult = await soulseekService.downloadTrack(
                makeTrackMatch({ username: "offline-user" }),
                "/music/offline.flac",
            );
            const unknownResult = await soulseekService.downloadTrack(
                makeTrackMatch({ username: "unknown-user" }),
                "/music/unknown.flac",
            );

            expect(skippedResult).toEqual({
                success: false,
                error: "Cannot connect to offline-user",
            });
            expect(unknownResult).toEqual({
                success: false,
                error: "Unexpected failure",
            });
            expect(JSON.stringify(mockSessionLog.mock.calls)).not.toContain(
                "Cannot connect to offline-user",
            );
            expect(JSON.stringify(mockSessionLog.mock.calls)).not.toContain(
                "/music/offline.flac",
            );
            expect(mockSessionLog).toHaveBeenCalledWith(
                "SOULSEEK",
                "Download failed (detail in server log)",
                "ERROR",
            );
            expect(
                (soulseekService as any).failedUsers.get("offline-user"),
            ).toEqual(expect.objectContaining({ failures: 1 }));
            expect(
                (soulseekService as any).failedUsers.has("unknown-user"),
            ).toBe(false);
            expect(mockLogError).toHaveBeenNthCalledWith(
                1,
                "Soulseek download failed",
                expect.objectContaining({ errorType: "user_offline" }),
            );
            expect(mockLogError).toHaveBeenNthCalledWith(
                2,
                "Soulseek download failed",
                expect.objectContaining({ errorType: "unknown" }),
            );
        });

        it("returns synchronous download errors when the client throws", async () => {
            jest.spyOn(
                soulseekService as any,
                "ensureConnected",
            ).mockResolvedValueOnce(undefined);
            (soulseekService as any).client = {
                search: jest.fn(),
                download: jest.fn(() => {
                    throw new Error("sync download failure");
                }),
            };

            const result = await soulseekService.downloadTrack(
                makeTrackMatch(),
                "/music/sync.flac",
            );

            expect(result).toEqual({
                success: false,
                error: "Synchronous error: sync download failure",
            });
            expect(JSON.stringify(mockSessionLog.mock.calls)).not.toContain(
                "sync download failure",
            );
            expect(mockSessionLog).toHaveBeenCalledWith(
                "SOULSEEK",
                "Download failed synchronously (detail in server log)",
                "ERROR",
            );
        });

        it("returns error when downloaded file is not written to disk", async () => {
            jest.spyOn(
                soulseekService as any,
                "ensureConnected",
            ).mockResolvedValueOnce(undefined);
            // The post-download check is `await stat(tempPath)`, which REJECTS
            // when the file is missing — that is the real "not written" path.
            // (Previously this test only set existsSync=false and left mockStat
            // returning undefined, so it passed for the wrong reason: reading
            // `.size` on undefined threw a TypeError that was swallowed into the
            // same "File not written" result. Reject mockStat so the genuine
            // not-found branch is exercised.)
            const enoent = Object.assign(new Error("ENOENT: no such file"), {
                code: "ENOENT",
            });
            mockStat.mockRejectedValueOnce(enoent);
            (soulseekService as any).client = {
                search: jest.fn(),
                download: jest.fn().mockResolvedValue({
                    path: "/music/missing.flac.part",
                    buffer: Buffer.from("ok"),
                    receivedBytes: 2,
                }),
            };

            const result = await soulseekService.downloadTrack(
                makeTrackMatch(),
                "/music/missing.flac",
            );

            // The error comes from stat() rejecting on the missing file, not
            // from an incidental TypeError — assert the verification ran.
            expect(mockStat).toHaveBeenCalledWith("/music/missing.flac.part");
            expect(result).toEqual({
                success: false,
                error: "File not written",
            });
        });

        it("returns success when download completes and file exists", async () => {
            jest.spyOn(
                soulseekService as any,
                "ensureConnected",
            ).mockResolvedValueOnce(undefined);
            const download = jest.fn().mockResolvedValue({
                path: "/music/success.flac.part",
                buffer: Buffer.from("ok"),
                receivedBytes: 2,
            });
            (soulseekService as any).client = {
                search: jest.fn(),
                download,
            };
            mockStat.mockResolvedValue({ size: 4096 });

            const result = await soulseekService.downloadTrack(
                makeTrackMatch(),
                "/music/success.flac",
            );

            expect(result).toEqual({ success: true });
            expect(download).toHaveBeenCalledWith(
                expect.objectContaining({
                    user: "user-1",
                    file: "/remote/Track.mp3",
                    size: 6 * ONE_MB,
                    path: "/music/success.flac.part",
                    signal: expect.any(AbortSignal),
                }),
            );
            expect(mockStat).toHaveBeenCalledWith("/music/success.flac.part");
            expect(mockRename).toHaveBeenCalledWith(
                "/music/success.flac.part",
                "/music/success.flac",
            );
        });

        it("cleans the temporary file when finalization fails", async () => {
            jest.spyOn(
                soulseekService as any,
                "ensureConnected",
            ).mockResolvedValueOnce(undefined);
            (soulseekService as any).client = {
                search: jest.fn(),
                download: jest.fn().mockResolvedValue({
                    path: "/music/finalize.flac.part",
                    buffer: Buffer.from("ok"),
                    receivedBytes: 2,
                }),
            };
            mockStat.mockResolvedValue({ size: 4096 });
            mockRename.mockRejectedValueOnce(new Error("EACCES"));
            mockRm.mockResolvedValue(undefined);

            await expect(
                soulseekService.downloadTrack(
                    makeTrackMatch(),
                    "/music/finalize.flac",
                ),
            ).resolves.toEqual({
                success: false,
                error: "File not written",
            });
            expect(mockRm).toHaveBeenCalledWith("/music/finalize.flac.part", {
                force: true,
            });
            expect(JSON.stringify(mockSessionLog.mock.calls)).not.toContain(
                "EACCES",
            );
            expect(mockLogError).toHaveBeenCalledWith(
                "Failed to finalize Soulseek download",
                expect.objectContaining({ error: expect.any(Error) }),
            );
        });
    });

    it("blocks users after repeated failures and cleans up stale entries", () => {
        const service = soulseekService as any;
        service.failedUsers.set("stale", {
            failures: 3,
            lastFailure: new Date(Date.now() - 600_000),
        });
        service.failedUsers.set("blocked", {
            failures: 1,
            lastFailure: new Date(),
        });
        service.failedUsers.set("active", {
            failures: 1,
            lastFailure: new Date(),
        });

        service.recordUserFailure("blocked");
        service.recordUserFailure("blocked");
        service.recordUserFailure("blocked");
        expect(service.failedUsers.get("blocked")?.failures).toBe(4);
        expect(service.isUserBlocked("blocked")).toBe(true);
        service.cleanupFailedUsers();
        expect(service.failedUsers.has("stale")).toBe(false);
        expect(service.failedUsers.has("active")).toBe(true);
        expect(service.failedUsers.has("blocked")).toBe(true);
        expect(service.isUserBlocked("active")).toBe(false);
    });

    it("removes stale block entries during isUserBlocked checks", () => {
        const service = soulseekService as any;
        service.failedUsers.set("expired", {
            failures: 5,
            lastFailure: new Date(Date.now() - 400_000),
        });

        expect(service.isUserBlocked("expired")).toBe(false);
        expect(service.failedUsers.has("expired")).toBe(false);
    });
});
