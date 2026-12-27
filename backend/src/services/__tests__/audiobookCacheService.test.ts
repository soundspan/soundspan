import path from "path";
import { Prisma } from "@prisma/client";

const mockGetAllAudiobooks = jest.fn();
const mockGetAudiobookListing = jest.fn();
const mockGetAudiobook = jest.fn();
jest.mock("../audiobookshelf", () => ({
    audiobookshelfService: {
        getAllAudiobooks: (...args: any[]) => mockGetAllAudiobooks(...args),
        getAudiobookListing: (...args: any[]) =>
            mockGetAudiobookListing(...args),
        getAudiobook: (...args: any[]) => mockGetAudiobook(...args),
    },
}));

const logger = {
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
};
logger.child.mockReturnValue(logger);
jest.mock("../../utils/logger", () => ({
    logger,
}));

const prisma = {
    audiobook: {
        upsert: jest.fn(),
        updateMany: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        deleteMany: jest.fn(),
    },
    audiobookProgress: {
        deleteMany: jest.fn(),
    },
    playbackState: {
        updateMany: jest.fn(),
    },
    federationTombstone: {
        createMany: jest.fn(),
    },
    $transaction: jest.fn(),
};
const transactionClient = {
    audiobook: {
        findMany: jest.fn(),
        deleteMany: jest.fn(),
    },
    audiobookProgress: {
        deleteMany: jest.fn(),
    },
    playbackState: {
        updateMany: jest.fn(),
    },
    federationTombstone: {
        createMany: jest.fn(),
    },
};
jest.mock("../../utils/db", () => ({
    prisma,
}));

const mockRunWithSchedulerClaim = jest.fn();
jest.mock("../../utils/schedulerClaim", () => ({
    AUDIOBOOK_SYNC_CLAIM_KEY: "scheduler-claim:audiobook-auto-sync",
    AUDIOBOOK_SYNC_CLAIM_TTL_MS: 2 * 60 * 60 * 1000,
    AUDIOBOOK_SYNC_WORK_TIMEOUT_MS: 2 * 60 * 60 * 1000 - 10 * 60_000,
    runWithSchedulerClaim: (...args: any[]) =>
        mockRunWithSchedulerClaim(...args),
}));

const fsPromises = {
    mkdir: jest.fn(),
    writeFile: jest.fn(),
    readdir: jest.fn(),
    unlink: jest.fn(),
};
jest.mock("fs/promises", () => ({
    __esModule: true,
    default: fsPromises,
}));

const mockGetSystemSettings = jest.fn();
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: (...args: any[]) => mockGetSystemSettings(...args),
}));

const mockConfig: {
    music: { musicPath: string };
    features: { federation: boolean };
    secretsDbOnly: boolean;
    audiobookshelf: { url: string; apiKey: string } | undefined;
} = {
    music: {
        musicPath: "/srv/music",
    },
    features: {
        federation: false,
    },
    secretsDbOnly: false,
    audiobookshelf: undefined,
};
jest.mock("../../config", () => ({ config: mockConfig }));

import { AudiobookCacheService } from "../audiobookCache";
import { MAX_EXTERNAL_IMAGE_BYTES } from "../imageProxy";

function buildBook(overrides: Record<string, any> = {}) {
    return {
        id: "book-1",
        title: "The Book",
        media: {
            duration: 3600,
            numTracks: 1,
            numChapters: 20,
            chapters: [
                { title: "Opening", start: 0, end: 1800 },
                { title: "Closing", start: 1800, end: 3600 },
            ],
            audioFiles: [{ filename: "The Book.m4b", duration: 3600 }],
            coverPath: "items/book-1/cover",
            metadata: {
                title: "The Book",
                authorName: "Author A",
                narratorName: "Narrator A",
                description: "Book description",
                publishedYear: "2024",
                publisher: "Publisher A",
                isbn: "isbn-1",
                asin: "asin-1",
                language: "en",
                genres: ["Fantasy"],
                seriesName: "Saga #2",
            },
        },
        tags: ["tag-1"],
        size: "1024",
        libraryId: "library-1",
        ...overrides,
    };
}

function createDeferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((resolvePromise) => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}

type AudiobookFixtureRow = {
    id: string;
    localCoverPath?: string | null;
    lastSyncedAt?: Date;
    libraryId?: string | null;
    peerId?: string | null;
};

function fixtureValue<T extends keyof AudiobookFixtureRow>(
    row: AudiobookFixtureRow,
    key: T,
    fallback: AudiobookFixtureRow[T],
): AudiobookFixtureRow[T] {
    return Object.prototype.hasOwnProperty.call(row, key) ? row[key] : fallback;
}

function matchesAudiobookWhere(
    row: AudiobookFixtureRow,
    where: Record<string, any>,
): boolean {
    const peerId = fixtureValue(row, "peerId", null);
    const libraryId = fixtureValue(row, "libraryId", "library-1");
    const lastSyncedAt = fixtureValue(row, "lastSyncedAt", new Date(0)) as Date;
    if (where.peerId === null && peerId !== null) return false;
    if (where.peerId?.not === null && peerId === null) return false;
    if (where.id?.in && !where.id.in.includes(row.id)) return false;
    if (where.lastSyncedAt?.lt && lastSyncedAt >= where.lastSyncedAt.lt) {
        return false;
    }
    if (where.libraryId?.in && !where.libraryId.in.includes(libraryId)) {
        return false;
    }
    if (typeof where.libraryId === "string" && libraryId !== where.libraryId) {
        return false;
    }
    if (where.libraryId?.not === null && libraryId === null) return false;
    if (where.libraryId?.notIn?.includes(libraryId)) return false;
    if (where.libraryId === null && libraryId !== null) return false;
    return true;
}

function mockAudiobookQueries({
    federatedRows = [],
    pruneRows = [],
    cachedRows = [],
}: {
    federatedRows?: any[];
    pruneRows?: any[];
    cachedRows?: any[];
} = {}) {
    const rows = [...federatedRows, ...pruneRows, ...cachedRows];
    prisma.audiobook.findMany.mockImplementation(async ({ where }) => {
        return rows.filter((row) => matchesAudiobookWhere(row, where ?? {}));
    });
    prisma.audiobook.count.mockImplementation(
        async ({ where }) =>
            rows.filter((row) => matchesAudiobookWhere(row, where ?? {}))
                .length,
    );
}

describe("audiobook cache service behavior", () => {
    const fetchMock = jest.fn();

    beforeEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        jest.resetAllMocks();
        logger.child.mockReturnValue(logger);

        (global as any).fetch = fetchMock;

        mockGetAllAudiobooks.mockResolvedValue([]);
        mockGetAudiobookListing.mockImplementation(async () => {
            const books = await mockGetAllAudiobooks();
            return {
                books,
                verifiedCompleteLibraryIds: new Set(
                    books
                        .map((book: any) => book.libraryId)
                        .filter(
                            (libraryId: unknown): libraryId is string =>
                                typeof libraryId === "string" &&
                                libraryId.length > 0,
                        ),
                ),
            };
        });
        mockGetAudiobook.mockResolvedValue(null);

        fsPromises.mkdir.mockResolvedValue(undefined);
        fsPromises.writeFile.mockResolvedValue(undefined);
        fsPromises.readdir.mockResolvedValue([]);
        fsPromises.unlink.mockResolvedValue(undefined);

        prisma.audiobook.upsert.mockResolvedValue({});
        prisma.audiobook.updateMany.mockResolvedValue({ count: 0 });
        prisma.audiobook.findUnique.mockResolvedValue(null);
        mockAudiobookQueries();
        transactionClient.audiobook.findMany.mockResolvedValue([]);
        transactionClient.audiobook.deleteMany.mockImplementation(
            async ({ where }: { where: { id: { in: string[] } } }) => ({
                count: where.id.in.length,
            }),
        );
        transactionClient.audiobookProgress.deleteMany.mockResolvedValue({
            count: 0,
        });
        transactionClient.playbackState.updateMany.mockResolvedValue({
            count: 0,
        });
        transactionClient.federationTombstone.createMany.mockResolvedValue({
            count: 0,
        });
        prisma.$transaction.mockImplementation(
            async (
                operation: (
                    transaction: typeof transactionClient,
                ) => Promise<any>,
            ) => operation(transactionClient),
        );
        mockRunWithSchedulerClaim.mockImplementation(
            async (
                _claimKey: string,
                _ttlMs: number,
                _operationName: string,
                operation: () => Promise<unknown>,
            ) => ({ acquired: true, value: await operation() }),
        );
        mockConfig.features.federation = false;
        mockConfig.audiobookshelf = undefined;

        mockGetSystemSettings.mockResolvedValue({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: "http://abs.local",
            audiobookshelfApiKey: "api-key",
        });

        fetchMock.mockResolvedValue(
            new Response(new Uint8Array(8), { status: 200 }),
        );
    });

    it("syncs all audiobooks, parses series metadata, and tracks per-book failures", async () => {
        const service = new AudiobookCacheService();

        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({ id: "book-1" }),
            buildBook({
                id: "book-2",
                media: {
                    metadata: {
                        title: "Broken Book",
                    },
                    coverPath: "items/book-2/cover",
                },
            }),
        ]);
        prisma.audiobook.upsert
            .mockResolvedValueOnce({})
            .mockRejectedValueOnce(new Error("db write failed"));

        const result = await service.syncAll();

        expect(result).toEqual({
            synced: 1,
            failed: 1,
            skipped: 0,
            deleted: 0,
            errors: [expect.stringContaining("Failed to sync Broken Book")],
        });
        expect(prisma.audiobook.upsert).toHaveBeenCalledTimes(2);

        const firstUpsertArg = prisma.audiobook.upsert.mock.calls[0][0];
        expect(firstUpsertArg.create).not.toHaveProperty("numChapters");
        expect(firstUpsertArg.create).toEqual(
            expect.objectContaining({
                id: "book-1",
                title: "The Book",
                author: "Author A",
                series: "Saga",
                seriesSequence: "2",
                libraryId: "library-1",
                coverUrl: "items/book-1/cover",
                localCoverPath: path.join(
                    "/srv/music",
                    "cover-cache",
                    "audiobooks",
                    "book-1.jpg",
                ),
                sections: {
                    kind: "chapters",
                    sections: [
                        { index: 0, title: "Opening", startSeconds: 0 },
                        {
                            index: 1,
                            title: "Closing",
                            startSeconds: 1800,
                        },
                    ],
                },
            }),
        );
        expect(firstUpsertArg.update.sections).toEqual(
            firstUpsertArg.create.sections,
        );
        expect(firstUpsertArg.update.libraryId).toBe("library-1");

        expect(fetchMock).toHaveBeenCalledWith(
            "http://abs.local/api/items/book-1/cover",
            {
                headers: {
                    Authorization: "Bearer api-key",
                },
                signal: expect.anything(),
            },
        );
    });

    it("throws when another audiobook sync holds the scheduler claim", async () => {
        const service = new AudiobookCacheService();
        mockRunWithSchedulerClaim.mockResolvedValueOnce({ acquired: false });

        await expect(service.syncAll()).rejects.toThrow(
            "audiobook sync already running",
        );
        expect(mockGetAllAudiobooks).not.toHaveBeenCalled();
        expect(mockRunWithSchedulerClaim).toHaveBeenCalledWith(
            "scheduler-claim:audiobook-auto-sync",
            2 * 60 * 60 * 1000,
            "full audiobook sync",
            expect.any(Function),
        );
    });

    it("skips syncMissing when another audiobook sync holds the scheduler claim", async () => {
        const service = new AudiobookCacheService();
        mockRunWithSchedulerClaim.mockResolvedValueOnce({ acquired: false });

        await expect(service.syncMissing()).resolves.toEqual({
            synced: 0,
            failed: 0,
            skipped: 0,
            deleted: 0,
            errors: [],
        });
        expect(mockGetAllAudiobooks).not.toHaveBeenCalled();
        expect(logger.debug).toHaveBeenCalledWith(
            "Skipped incremental audiobook sync because another audiobook sync is running",
        );
        expect(mockRunWithSchedulerClaim).toHaveBeenCalledWith(
            "scheduler-claim:audiobook-auto-sync",
            2 * 60 * 60 * 1000,
            "incremental audiobook sync",
            expect.any(Function),
        );
    });

    it("releases the scheduler claim after a successful sync", async () => {
        const service = new AudiobookCacheService();
        let lockHeld = false;
        mockRunWithSchedulerClaim.mockImplementation(
            async (
                _claimKey: string,
                _ttlMs: number,
                _operationName: string,
                operation: () => Promise<unknown>,
            ) => {
                if (lockHeld) return { acquired: false };
                lockHeld = true;
                try {
                    return { acquired: true, value: await operation() };
                } finally {
                    lockHeld = false;
                }
            },
        );

        await expect(service.syncAll()).resolves.toEqual(
            expect.objectContaining({ deleted: 0 }),
        );
        expect(lockHeld).toBe(false);
        await expect(service.syncMissing()).resolves.toEqual(
            expect.objectContaining({ synced: 0 }),
        );
    });

    it("releases the scheduler claim after a failed sync", async () => {
        const service = new AudiobookCacheService();
        let lockHeld = false;
        mockRunWithSchedulerClaim.mockImplementation(
            async (
                _claimKey: string,
                _ttlMs: number,
                _operationName: string,
                operation: () => Promise<unknown>,
            ) => {
                if (lockHeld) return { acquired: false };
                lockHeld = true;
                try {
                    return { acquired: true, value: await operation() };
                } finally {
                    lockHeld = false;
                }
            },
        );
        mockGetAudiobookListing.mockRejectedValueOnce(new Error("sync failed"));

        await expect(service.syncAll()).rejects.toThrow("sync failed");
        expect(lockHeld).toBe(false);

        await expect(service.syncAll()).resolves.toEqual(
            expect.objectContaining({ deleted: 0 }),
        );
    });

    it("keeps the claim until timed-out full sync work actually settles", async () => {
        jest.useFakeTimers();
        const service = new AudiobookCacheService();
        const listingRequested = createDeferred();
        const releaseListing = createDeferred();
        const bodySettled = createDeferred();
        let lockHeld = false;
        mockGetAudiobookListing.mockImplementationOnce(async () => {
            listingRequested.resolve();
            await releaseListing.promise;
            return { books: [], verifiedCompleteLibraryIds: new Set() };
        });
        mockRunWithSchedulerClaim.mockImplementationOnce(
            async (
                _claimKey: string,
                _ttlMs: number,
                _operationName: string,
                operation: () => Promise<unknown>,
            ) => {
                lockHeld = true;
                try {
                    return { acquired: true, value: await operation() };
                } finally {
                    lockHeld = false;
                    bodySettled.resolve();
                }
            },
        );

        const sync = service.syncAll();
        await listingRequested.promise;
        const rejection = expect(sync).rejects.toThrow(
            "Full audiobook sync timed out after 6600000ms",
        );
        await jest.advanceTimersByTimeAsync(2 * 60 * 60 * 1000 - 10 * 60_000);
        await rejection;
        expect(lockHeld).toBe(true);

        releaseListing.resolve();
        await bodySettled.promise;
        expect(lockHeld).toBe(false);
    });

    it("does not overwrite a federated audiobook whose id collides with ABS", async () => {
        const service = new AudiobookCacheService();
        const federatedRow = {
            id: "colliding-book",
            peerId: "peer-1",
            title: "Federated Title",
            localCoverPath: "/federated/cover.jpg",
        };
        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({ id: "colliding-book" }),
        ]);
        mockAudiobookQueries({ federatedRows: [federatedRow] });

        const result = await service.syncAll();

        expect(prisma.audiobook.upsert).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(result).toEqual({
            synced: 0,
            failed: 0,
            skipped: 1,
            deleted: 0,
            errors: [],
        });
        expect(logger.warn).toHaveBeenCalledWith(
            "Skipped ABS book whose id collides with a federated audiobook",
            { audiobookId: "colliding-book" },
        );
    });

    it("prunes local audiobooks missing from a full ABS listing", async () => {
        const service = new AudiobookCacheService();
        const coverPath = path.join(
            "/srv/music",
            "cover-cache",
            "audiobooks",
            "stale-cover.jpg",
        );

        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({ id: "current-book" }),
        ]);
        mockAudiobookQueries({
            pruneRows: [{ id: "stale-book", localCoverPath: coverPath }],
        });

        const result = await service.syncAll();

        expect(prisma.audiobook.findMany).toHaveBeenCalledWith({
            where: {
                peerId: null,
                libraryId: { in: ["library-1"] },
                lastSyncedAt: { lt: expect.any(Date) },
            },
            select: { id: true, localCoverPath: true },
        });
        expect(transactionClient.audiobook.deleteMany).toHaveBeenCalledWith({
            where: {
                id: { in: ["stale-book"] },
                peerId: null,
                lastSyncedAt: { lt: expect.any(Date) },
            },
        });
        expect(
            transactionClient.audiobookProgress.deleteMany,
        ).not.toHaveBeenCalled();
        expect(
            transactionClient.playbackState.updateMany,
        ).not.toHaveBeenCalled();
        expect(
            transactionClient.federationTombstone.createMany,
        ).not.toHaveBeenCalled();
        expect(prisma.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(prisma.audiobookProgress.deleteMany).not.toHaveBeenCalled();
        expect(prisma.playbackState.updateMany).not.toHaveBeenCalled();
        expect(prisma.federationTombstone.createMany).not.toHaveBeenCalled();
        expect(fsPromises.unlink).toHaveBeenCalledWith(coverPath);
        expect(result.deleted).toBe(1);
    });

    it("prunes only rows from libraries with verified-complete listings", async () => {
        const service = new AudiobookCacheService();
        const libraryABook = buildBook({
            id: "library-a-current",
            libraryId: "library-a",
        });
        mockGetAllAudiobooks.mockResolvedValue([libraryABook]);
        mockGetAudiobookListing.mockResolvedValue({
            books: [libraryABook],
            verifiedCompleteLibraryIds: new Set(["library-a"]),
        });
        mockAudiobookQueries({
            pruneRows: [
                {
                    id: "library-a-stale",
                    libraryId: "library-a",
                    localCoverPath: null,
                },
                {
                    id: "library-b-stale",
                    libraryId: "library-b",
                    localCoverPath: null,
                },
            ],
        });

        const result = await service.syncAll();

        expect(result.deleted).toBe(1);
        expect(transactionClient.audiobook.deleteMany).toHaveBeenCalledWith({
            where: {
                id: { in: ["library-a-stale"] },
                peerId: null,
                lastSyncedAt: { lt: expect.any(Date) },
            },
        });
        expect(prisma.audiobook.findMany).toHaveBeenCalledWith({
            where: {
                peerId: null,
                libraryId: { in: ["library-a"] },
                lastSyncedAt: { lt: expect.any(Date) },
            },
            select: { id: true, localCoverPath: true },
        });
        expect(logger.debug).toHaveBeenCalledWith(
            "Skipped 1 audiobooks from libraries without verified-complete listings during prune",
        );
    });

    it("spares a verified library with a bogus-empty listing", async () => {
        const service = new AudiobookCacheService();
        const libraryABook = buildBook({
            id: "library-a-current",
            libraryId: "library-a",
        });
        mockGetAudiobookListing.mockResolvedValue({
            books: [libraryABook],
            verifiedCompleteLibraryIds: new Set(["library-a", "library-b"]),
        });
        mockAudiobookQueries({
            pruneRows: [
                {
                    id: "library-a-stale",
                    libraryId: "library-a",
                    localCoverPath: null,
                },
                {
                    id: "library-b-stale",
                    libraryId: "library-b",
                    localCoverPath: null,
                },
            ],
        });

        const result = await service.syncAll();

        expect(result.deleted).toBe(1);
        expect(transactionClient.audiobook.deleteMany).toHaveBeenCalledWith({
            where: {
                id: { in: ["library-a-stale"] },
                peerId: null,
                lastSyncedAt: { lt: expect.any(Date) },
            },
        });
        expect(prisma.audiobook.findMany).toHaveBeenCalledWith({
            where: {
                peerId: null,
                libraryId: { in: ["library-a"] },
                lastSyncedAt: { lt: expect.any(Date) },
            },
            select: { id: true, localCoverPath: true },
        });
        expect(logger.warn).toHaveBeenCalledWith(
            "Skipped pruning audiobook library library-b because Audiobookshelf returned an empty listing while 1 local rows exist",
        );
        expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it("never prunes rows with an unknown library and warns once with the count", async () => {
        const service = new AudiobookCacheService();
        const currentBook = buildBook({
            id: "library-a-current",
            libraryId: "library-a",
        });
        mockGetAllAudiobooks.mockResolvedValue([currentBook]);
        mockGetAudiobookListing.mockResolvedValue({
            books: [currentBook],
            verifiedCompleteLibraryIds: new Set(["library-a"]),
        });
        mockAudiobookQueries({
            pruneRows: [
                {
                    id: "unknown-library-book",
                    libraryId: null,
                    localCoverPath: null,
                },
            ],
        });

        const result = await service.syncAll();

        expect(result.deleted).toBe(0);
        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            "skipped 1 audiobooks with unknown library during prune",
        );
    });

    it("syncs books from an unverified listing without pruning that library", async () => {
        const service = new AudiobookCacheService();
        const currentBook = buildBook({
            id: "unverified-current",
            libraryId: "unverified-library",
        });
        mockGetAllAudiobooks.mockResolvedValue([currentBook]);
        mockGetAudiobookListing.mockResolvedValue({
            books: [currentBook],
            verifiedCompleteLibraryIds: new Set(),
        });
        mockAudiobookQueries({
            pruneRows: [
                {
                    id: "unverified-stale",
                    libraryId: "unverified-library",
                    localCoverPath: null,
                },
            ],
        });

        const result = await service.syncAll();

        expect(result.synced).toBe(1);
        expect(result.deleted).toBe(0);
        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(logger.debug).toHaveBeenCalledWith(
            "Skipped 1 audiobooks from libraries without verified-complete listings during prune",
        );
    });

    it("does not select or prune federated audiobook mirrors", async () => {
        const service = new AudiobookCacheService();
        const federatedRow = {
            id: "federated-book",
            peerId: "peer-1",
            localCoverPath: null,
        };
        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({ id: "current-book" }),
        ]);
        mockAudiobookQueries({ federatedRows: [federatedRow] });

        const result = await service.syncAll();

        expect(result.deleted).toBe(0);
        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(prisma.audiobook.findMany).toHaveBeenCalledWith({
            where: {
                peerId: null,
                libraryId: { in: ["library-1"] },
                lastSyncedAt: { lt: expect.any(Date) },
            },
            select: { id: true, localCoverPath: true },
        });
    });

    it("skips pruning when the ABS listing contains an item without an id", async () => {
        const service = new AudiobookCacheService();
        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({ id: "current-book" }),
            {},
        ]);
        mockAudiobookQueries({
            pruneRows: [{ id: "stale-book", localCoverPath: null }],
        });

        const result = await service.syncAll();

        expect(prisma.audiobook.upsert).toHaveBeenCalledTimes(1);
        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining(
                "Skipped pruning audiobooks because Audiobookshelf returned a malformed listing",
            ),
        );
        expect(result.deleted).toBe(0);
    });

    it("skips pruning when ABS returns an empty listing but local books exist", async () => {
        const service = new AudiobookCacheService();
        mockAudiobookQueries({
            pruneRows: [{ id: "local-book", localCoverPath: null }],
        });

        const result = await service.syncAll();

        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(
            transactionClient.audiobookProgress.deleteMany,
        ).not.toHaveBeenCalled();
        expect(
            transactionClient.playbackState.updateMany,
        ).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining(
                "Skipped pruning audiobooks because Audiobookshelf returned an empty listing",
            ),
        );
        expect(result).toEqual({
            synced: 0,
            failed: 0,
            skipped: 0,
            deleted: 0,
            errors: [],
        });
    });

    it("completes an empty full sync when no local books exist", async () => {
        const service = new AudiobookCacheService();

        const result = await service.syncAll();

        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalledWith(
            expect.stringContaining("Skipped pruning audiobooks"),
        );
        expect(result.deleted).toBe(0);
    });

    it("writes audiobook tombstones for pruned rows when federation is enabled", async () => {
        const service = new AudiobookCacheService();
        mockConfig.features.federation = true;
        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({ id: "current-book" }),
        ]);
        mockAudiobookQueries({
            pruneRows: [
                { id: "stale-1", localCoverPath: null },
                { id: "stale-2", localCoverPath: null },
            ],
        });

        const result = await service.syncAll();

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(
            transactionClient.federationTombstone.createMany,
        ).toHaveBeenCalledWith({
            data: [
                { entityType: "audiobook", entityId: "stale-1" },
                { entityType: "audiobook", entityId: "stale-2" },
            ],
        });
        expect(transactionClient.audiobook.deleteMany).toHaveBeenCalledTimes(1);
        expect(
            transactionClient.audiobookProgress.deleteMany,
        ).not.toHaveBeenCalled();
        expect(
            transactionClient.playbackState.updateMany,
        ).not.toHaveBeenCalled();
        expect(prisma.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(prisma.audiobookProgress.deleteMany).not.toHaveBeenCalled();
        expect(prisma.playbackState.updateMany).not.toHaveBeenCalled();
        expect(prisma.federationTombstone.createMany).not.toHaveBeenCalled();
        expect(result.deleted).toBe(2);
    });

    it("tolerates missing and failed cover cleanup after pruning", async () => {
        const service = new AudiobookCacheService();
        const missingError = Object.assign(new Error("missing"), {
            code: "ENOENT",
        });
        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({ id: "current-book" }),
        ]);
        mockAudiobookQueries({
            pruneRows: [
                { id: "stale-missing", localCoverPath: null },
                { id: "stale-denied", localCoverPath: null },
            ],
        });
        fsPromises.unlink
            .mockRejectedValueOnce(missingError)
            .mockRejectedValueOnce(new Error("EACCES"));

        await expect(service.syncAll()).resolves.toEqual(
            expect.objectContaining({ deleted: 2 }),
        );
        expect(fsPromises.unlink).toHaveBeenNthCalledWith(
            1,
            path.join(
                "/srv/music",
                "cover-cache",
                "audiobooks",
                "stale-missing.jpg",
            ),
        );
        expect(fsPromises.unlink).toHaveBeenNthCalledWith(
            2,
            path.join(
                "/srv/music",
                "cover-cache",
                "audiobooks",
                "stale-denied.jpg",
            ),
        );
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining("Failed to delete audiobook cover"),
            expect.objectContaining({ audiobookId: "stale-denied" }),
        );
    });

    it("prunes a row with an unsafe stored cover path without unlinking that path", async () => {
        const service = new AudiobookCacheService();
        const unsafePath = "/srv/music/Albums/song.flac";
        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({ id: "current-book" }),
        ]);
        mockAudiobookQueries({
            pruneRows: [{ id: "stale-book", localCoverPath: unsafePath }],
        });

        const result = await service.syncAll();

        expect(result.deleted).toBe(1);
        expect(transactionClient.audiobook.deleteMany).toHaveBeenCalledTimes(1);
        expect(fsPromises.unlink).not.toHaveBeenCalledWith(unsafePath);
        expect(logger.warn).toHaveBeenCalledWith(
            "Skipped unsafe audiobook cover path",
            { audiobookId: "stale-book" },
        );
    });

    it("spares a row refreshed after the prune cutoff", async () => {
        const service = new AudiobookCacheService();
        let pruneCutoff: Date | undefined;
        let refreshedAt: Date | undefined;
        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({ id: "current-book" }),
        ]);
        prisma.audiobook.findMany.mockImplementation(async ({ where }) => {
            if (where?.peerId?.not === null) return [];
            if (where?.peerId === null && where?.lastSyncedAt) {
                const selectedCutoff = where.lastSyncedAt.lt as Date;
                pruneCutoff = selectedCutoff;
                refreshedAt = new Date(selectedCutoff.getTime() + 1_000);
                return [
                    {
                        id: "concurrently-refreshed-book",
                        localCoverPath: null,
                        lastSyncedAt: refreshedAt,
                    },
                ];
            }
            if (where?.id?.in) {
                return [{ id: "concurrently-refreshed-book" }];
            }
            return [];
        });
        transactionClient.audiobook.deleteMany.mockImplementationOnce(
            async ({ where }) => {
                const deleteCutoff = where.lastSyncedAt?.lt;
                const isProtected =
                    deleteCutoff instanceof Date &&
                    refreshedAt instanceof Date &&
                    refreshedAt >= deleteCutoff;
                return { count: isProtected ? 0 : 1 };
            },
        );
        transactionClient.audiobook.findMany.mockResolvedValueOnce([
            { id: "concurrently-refreshed-book" },
        ]);

        const result = await service.syncAll();

        expect(pruneCutoff).toBeInstanceOf(Date);
        expect(refreshedAt!.getTime()).toBeGreaterThan(pruneCutoff!.getTime());
        expect(transactionClient.audiobook.deleteMany).toHaveBeenCalledWith({
            where: {
                id: { in: ["concurrently-refreshed-book"] },
                peerId: null,
                lastSyncedAt: { lt: pruneCutoff },
            },
        });
        expect(result.deleted).toBe(0);
        expect(fsPromises.unlink).not.toHaveBeenCalled();
    });

    it("prunes stale audiobooks in batches of at most 100", async () => {
        const service = new AudiobookCacheService();
        const staleRows = Array.from({ length: 101 }, (_, index) => ({
            id: `stale-${index}`,
            localCoverPath: null,
        }));
        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({ id: "current-book" }),
        ]);
        mockAudiobookQueries({ pruneRows: staleRows });

        const result = await service.syncAll();

        expect(transactionClient.audiobook.deleteMany).toHaveBeenCalledTimes(2);
        for (const [args] of transactionClient.audiobook.deleteMany.mock
            .calls) {
            expect(args.where.id.in.length).toBeLessThanOrEqual(100);
        }
        expect(prisma.$transaction).toHaveBeenCalledTimes(2);
        expect(result.deleted).toBe(101);
    });

    it("surfaces an expired deadline before opening a prune transaction", async () => {
        const service = new AudiobookCacheService();

        await expect(
            (service as any).pruneAudiobookBatches(
                [{ id: "stale-book", localCoverPath: null }],
                new Date(),
                Date.now() - 1,
            ),
        ).rejects.toMatchObject({
            name: "AudiobookSyncTimeoutError",
            message: "Full audiobook sync timed out after 6600000ms",
        });
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("surfaces an expired deadline before reconciling a cached library id", async () => {
        const service = new AudiobookCacheService();

        await expect(
            (service as any).reconcileCachedLibraryIds(
                [buildBook({ id: "moved-book", libraryId: "library-b" })],
                [{ id: "moved-book", libraryId: "library-a" }],
                Date.now() - 1,
            ),
        ).rejects.toMatchObject({
            name: "AudiobookSyncTimeoutError",
            message: "Full audiobook sync timed out after 6600000ms",
        });
        expect(prisma.audiobook.updateMany).not.toHaveBeenCalled();
    });

    it("cleans a committed prune batch before surfacing an expired deadline", async () => {
        const service = new AudiobookCacheService();
        const staleRows = Array.from({ length: 101 }, (_, index) => ({
            id: `stale-${index}`,
            localCoverPath: null,
        }));
        let now = 99;
        jest.spyOn(Date, "now").mockImplementation(() => now);
        prisma.$transaction.mockImplementationOnce(
            async (
                operation: (
                    transaction: typeof transactionClient,
                ) => Promise<any>,
            ) => {
                const deletedRows = await operation(transactionClient);
                now = 100;
                return deletedRows;
            },
        );

        await expect(
            (service as any).pruneAudiobookBatches(staleRows, new Date(), 100),
        ).rejects.toMatchObject({ name: "AudiobookSyncTimeoutError" });

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(fsPromises.unlink).toHaveBeenCalledTimes(100);
        expect(fsPromises.unlink).not.toHaveBeenCalledWith(
            path.join(
                "/srv/music",
                "cover-cache",
                "audiobooks",
                "stale-100.jpg",
            ),
        );
    });

    it("stops syncing at the next book boundary when the deadline expires", async () => {
        const service = new AudiobookCacheService();
        jest.spyOn(Date, "now").mockReturnValueOnce(99).mockReturnValue(100);
        const result = {
            synced: 0,
            failed: 0,
            skipped: 0,
            deleted: 0,
            errors: [],
        };

        await expect(
            (service as any).syncBooks(
                [buildBook({ id: "book-1" }), buildBook({ id: "book-2" })],
                result,
                { logEachBook: false },
                100,
            ),
        ).rejects.toMatchObject({ name: "AudiobookSyncTimeoutError" });
        expect(prisma.audiobook.upsert).toHaveBeenCalledTimes(1);
        expect(prisma.audiobook.upsert).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: "book-1" } }),
        );
    });

    it("surfaces a second prune batch failure after cleaning only the first batch covers", async () => {
        const service = new AudiobookCacheService();
        const staleRows = Array.from({ length: 101 }, (_, index) => ({
            id: `stale-${index}`,
            localCoverPath: null,
        }));
        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({ id: "current-book" }),
        ]);
        mockAudiobookQueries({ pruneRows: staleRows });
        prisma.$transaction
            .mockImplementationOnce(
                async (
                    operation: (
                        transaction: typeof transactionClient,
                    ) => Promise<any>,
                ) => operation(transactionClient),
            )
            .mockRejectedValueOnce(new Error("second batch failed"));

        await expect(service.syncAll()).rejects.toThrow("second batch failed");

        expect(prisma.$transaction).toHaveBeenCalledTimes(2);
        expect(transactionClient.audiobook.deleteMany).toHaveBeenCalledTimes(1);
        expect(
            transactionClient.audiobook.deleteMany.mock.calls[0][0].where.id.in,
        ).toHaveLength(100);
        expect(fsPromises.unlink).toHaveBeenCalledTimes(100);
        expect(fsPromises.unlink).not.toHaveBeenCalledWith(
            path.join(
                "/srv/music",
                "cover-cache",
                "audiobooks",
                "stale-100.jpg",
            ),
        );
    });

    it("waits for a batch transaction to resolve before unlinking its covers", async () => {
        const service = new AudiobookCacheService();
        const transactionStarted = createDeferred();
        const releaseTransaction = createDeferred();
        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({ id: "current-book" }),
        ]);
        mockAudiobookQueries({
            pruneRows: [{ id: "stale-book", localCoverPath: null }],
        });
        prisma.$transaction.mockImplementationOnce(
            async (
                operation: (
                    transaction: typeof transactionClient,
                ) => Promise<any>,
            ) => {
                const deletedRows = await operation(transactionClient);
                transactionStarted.resolve();
                await releaseTransaction.promise;
                return deletedRows;
            },
        );

        const sync = service.syncAll();
        await transactionStarted.promise;

        expect(fsPromises.unlink).not.toHaveBeenCalled();
        releaseTransaction.resolve();
        await expect(sync).resolves.toEqual(
            expect.objectContaining({ deleted: 1 }),
        );
        expect(fsPromises.unlink).toHaveBeenCalledTimes(1);
    });

    it("syncs only audiobooks missing from the local ABS cache", async () => {
        const service = new AudiobookCacheService();
        const books = [
            buildBook({ id: "book-1" }),
            buildBook({ id: "book-2" }),
        ];

        mockGetAudiobookListing.mockResolvedValue({
            books,
            verifiedCompleteLibraryIds: new Set(["library-1"]),
        });
        mockAudiobookQueries({ cachedRows: [{ id: "book-1" }] });

        const result = await service.syncMissing();

        expect(mockGetAudiobookListing).toHaveBeenCalledTimes(1);
        expect(mockGetAllAudiobooks).not.toHaveBeenCalled();
        expect(prisma.audiobook.findMany).toHaveBeenCalledWith({
            where: { peerId: null },
            select: { id: true, libraryId: true },
        });
        expect(result).toEqual({
            synced: 1,
            failed: 0,
            skipped: 1,
            deleted: 0,
            errors: [],
        });
        expect(prisma.audiobook.upsert).toHaveBeenCalledTimes(1);
        expect(prisma.audiobook.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: "book-2" },
            }),
        );
        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(
            transactionClient.audiobookProgress.deleteMany,
        ).not.toHaveBeenCalled();
        expect(
            transactionClient.playbackState.updateMany,
        ).not.toHaveBeenCalled();
        expect(
            transactionClient.federationTombstone.createMany,
        ).not.toHaveBeenCalled();
    });

    it("prunes an absent local audiobook after the incremental absence grace", async () => {
        jest.useFakeTimers({
            now: new Date("2026-08-26T12:00:00.000Z"),
        });
        const absenceGraceMs = 5 * 60 * 1000;
        const service = new AudiobookCacheService();
        const coverPath = path.join(
            "/srv/music",
            "cover-cache",
            "audiobooks",
            "stale-cover.jpg",
        );
        const currentBook = buildBook({ id: "current-book" });
        mockGetAudiobookListing.mockResolvedValue({
            books: [currentBook],
            verifiedCompleteLibraryIds: new Set(["library-1"]),
        });
        mockAudiobookQueries({
            pruneRows: [{ id: "stale-book", localCoverPath: coverPath }],
            cachedRows: [{ id: "current-book", libraryId: "library-1" }],
        });

        const firstResult = await service.syncMissing();

        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(firstResult.deleted).toBe(0);
        expect(logger.debug).toHaveBeenCalledWith(
            "Deferred pruning 1 audiobook during the absence grace period",
        );

        jest.advanceTimersByTime(absenceGraceMs - 1);
        const secondResult = await service.syncMissing();

        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(secondResult.deleted).toBe(0);

        jest.advanceTimersByTime(1);
        const thirdResult = await service.syncMissing();

        const pruneCutoff = transactionClient.audiobook.deleteMany.mock
            .calls[0][0].where.lastSyncedAt.lt as Date;
        expect(mockGetAllAudiobooks).not.toHaveBeenCalled();
        expect(prisma.audiobook.upsert).not.toHaveBeenCalled();
        expect(fsPromises.mkdir).not.toHaveBeenCalled();
        expect(prisma.audiobook.findMany).toHaveBeenCalledWith({
            where: {
                peerId: null,
                libraryId: { in: ["library-1"] },
                lastSyncedAt: { lt: pruneCutoff },
            },
            select: { id: true, localCoverPath: true },
        });
        expect(transactionClient.audiobook.deleteMany).toHaveBeenCalledWith({
            where: {
                id: { in: ["stale-book"] },
                peerId: null,
                lastSyncedAt: { lt: pruneCutoff },
            },
        });
        expect(
            transactionClient.audiobookProgress.deleteMany,
        ).not.toHaveBeenCalled();
        expect(
            transactionClient.playbackState.updateMany,
        ).not.toHaveBeenCalled();
        expect(
            transactionClient.federationTombstone.createMany,
        ).not.toHaveBeenCalled();
        expect(fsPromises.unlink).toHaveBeenCalledWith(coverPath);
        expect(thirdResult).toEqual({
            synced: 0,
            failed: 0,
            skipped: 1,
            deleted: 1,
            errors: [],
        });
    });

    it("syncs a missing book and prunes an absent book across incremental cycles", async () => {
        jest.useFakeTimers({
            now: new Date("2026-08-26T12:00:00.000Z"),
        });
        const service = new AudiobookCacheService();
        const books = [
            buildBook({ id: "current-book" }),
            buildBook({ id: "new-book" }),
        ];
        mockGetAudiobookListing.mockResolvedValue({
            books,
            verifiedCompleteLibraryIds: new Set(["library-1"]),
        });
        mockAudiobookQueries({
            pruneRows: [{ id: "stale-book", localCoverPath: null }],
            cachedRows: [{ id: "current-book", libraryId: "library-1" }],
        });

        const firstResult = await service.syncMissing();

        expect(prisma.audiobook.upsert).toHaveBeenCalledTimes(1);
        expect(prisma.audiobook.upsert).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: "new-book" } }),
        );
        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(firstResult).toEqual({
            synced: 1,
            failed: 0,
            skipped: 1,
            deleted: 0,
            errors: [],
        });

        mockAudiobookQueries({
            pruneRows: [{ id: "stale-book", localCoverPath: null }],
            cachedRows: [
                { id: "current-book", libraryId: "library-1" },
                { id: "new-book", libraryId: "library-1" },
            ],
        });
        jest.advanceTimersByTime(5 * 60 * 1000);
        const secondResult = await service.syncMissing();

        expect(transactionClient.audiobook.deleteMany).toHaveBeenCalledWith({
            where: {
                id: { in: ["stale-book"] },
                peerId: null,
                lastSyncedAt: { lt: expect.any(Date) },
            },
        });
        expect(secondResult).toEqual({
            synced: 0,
            failed: 0,
            skipped: 2,
            deleted: 1,
            errors: [],
        });
    });

    it("incrementally prunes only verified-complete libraries", async () => {
        jest.useFakeTimers({
            now: new Date("2026-08-26T12:00:00.000Z"),
        });
        const service = new AudiobookCacheService();
        const currentBook = buildBook({
            id: "library-a-current",
            libraryId: "library-a",
        });
        mockGetAudiobookListing.mockResolvedValue({
            books: [currentBook],
            verifiedCompleteLibraryIds: new Set(["library-a"]),
        });
        mockAudiobookQueries({
            pruneRows: [
                {
                    id: "library-a-stale",
                    libraryId: "library-a",
                    localCoverPath: null,
                },
                {
                    id: "library-b-stale",
                    libraryId: "library-b",
                    localCoverPath: null,
                },
            ],
            cachedRows: [{ id: "library-a-current", libraryId: "library-a" }],
        });

        const firstResult = await service.syncMissing();

        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(firstResult.deleted).toBe(0);

        jest.advanceTimersByTime(5 * 60 * 1000);
        const secondResult = await service.syncMissing();

        expect(prisma.audiobook.findMany).toHaveBeenCalledWith({
            where: {
                peerId: null,
                libraryId: { in: ["library-a"] },
                lastSyncedAt: { lt: expect.any(Date) },
            },
            select: { id: true, localCoverPath: true },
        });
        expect(transactionClient.audiobook.deleteMany).toHaveBeenCalledWith({
            where: {
                id: { in: ["library-a-stale"] },
                peerId: null,
                lastSyncedAt: { lt: expect.any(Date) },
            },
        });
        expect(secondResult.deleted).toBe(1);
    });

    it("restarts the incremental absence grace after a candidate reappears", async () => {
        jest.useFakeTimers({
            now: new Date("2026-08-26T12:00:00.000Z"),
        });
        const service = new AudiobookCacheService();
        const currentBook = buildBook({ id: "current-book" });
        const staleBook = buildBook({ id: "stale-book" });
        mockAudiobookQueries({
            pruneRows: [{ id: "stale-book", localCoverPath: null }],
            cachedRows: [{ id: "current-book", libraryId: "library-1" }],
        });
        mockGetAudiobookListing.mockResolvedValueOnce({
            books: [currentBook],
            verifiedCompleteLibraryIds: new Set(["library-1"]),
        });

        const firstResult = await service.syncMissing();

        expect(firstResult.deleted).toBe(0);
        jest.advanceTimersByTime(5 * 60 * 1000);
        mockGetAudiobookListing.mockResolvedValueOnce({
            books: [currentBook, staleBook],
            verifiedCompleteLibraryIds: new Set(["library-1"]),
        });

        const secondResult = await service.syncMissing();

        expect(secondResult.deleted).toBe(0);
        mockGetAudiobookListing.mockResolvedValueOnce({
            books: [currentBook],
            verifiedCompleteLibraryIds: new Set(["library-1"]),
        });

        const thirdResult = await service.syncMissing();

        expect(thirdResult.deleted).toBe(0);
        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(
            logger.debug.mock.calls.filter(
                ([message]) =>
                    message ===
                    "Deferred pruning 1 audiobook during the absence grace period",
            ),
        ).toHaveLength(2);
    });

    it("reconciles a cached audiobook moved to another ABS library", async () => {
        jest.useFakeTimers({
            now: new Date("2026-08-26T12:00:00.000Z"),
        });
        const service = new AudiobookCacheService();
        const lastSyncedAt = new Date("2026-08-26T11:00:00.000Z");
        const cachedRows = [
            {
                id: "moved-book",
                libraryId: "library-a",
                lastSyncedAt,
                localCoverPath: null,
            },
        ];
        const movedBook = buildBook({
            id: "moved-book",
            libraryId: "library-b",
        });
        mockGetAudiobookListing.mockResolvedValue({
            books: [movedBook],
            verifiedCompleteLibraryIds: new Set(["library-a", "library-b"]),
        });
        mockAudiobookQueries({ cachedRows });

        const moveResult = await service.syncMissing();

        expect(prisma.audiobook.updateMany).toHaveBeenCalledTimes(1);
        expect(prisma.audiobook.updateMany).toHaveBeenCalledWith({
            where: { id: { in: ["moved-book"] }, peerId: null },
            data: { libraryId: "library-b" },
        });
        expect(cachedRows[0].lastSyncedAt).toBe(lastSyncedAt);
        expect(
            prisma.audiobook.updateMany.mock.calls[0][0].data,
        ).not.toHaveProperty("lastSyncedAt");
        expect(moveResult.deleted).toBe(0);

        cachedRows[0].libraryId = "library-b";
        const remainingBook = buildBook({
            id: "remaining-book",
            libraryId: "library-b",
        });
        cachedRows.push({
            id: "remaining-book",
            libraryId: "library-b",
            lastSyncedAt,
            localCoverPath: null,
        });
        mockGetAudiobookListing.mockResolvedValue({
            books: [remainingBook],
            verifiedCompleteLibraryIds: new Set(["library-a", "library-b"]),
        });
        mockAudiobookQueries({ cachedRows });

        const deferredResult = await service.syncMissing();

        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(deferredResult.deleted).toBe(0);

        jest.advanceTimersByTime(5 * 60 * 1000 + 1);
        const pruneResult = await service.syncMissing();

        expect(transactionClient.audiobook.deleteMany).toHaveBeenCalledWith({
            where: {
                id: { in: ["moved-book"] },
                peerId: null,
                lastSyncedAt: { lt: expect.any(Date) },
            },
        });
        expect(pruneResult.deleted).toBe(1);
    });

    it("does not update cached library ids when no audiobook moved", async () => {
        const service = new AudiobookCacheService();
        const listedBook = buildBook({
            id: "listed-book",
            libraryId: "library-a",
        });
        mockGetAudiobookListing.mockResolvedValue({
            books: [listedBook],
            verifiedCompleteLibraryIds: new Set(["library-a"]),
        });
        mockAudiobookQueries({
            cachedRows: [{ id: "listed-book", libraryId: "library-a" }],
        });

        await service.syncMissing();

        expect(prisma.audiobook.updateMany).not.toHaveBeenCalled();
    });

    it("fails closed when an incremental listing is empty but local rows exist", async () => {
        const service = new AudiobookCacheService();
        mockGetAudiobookListing.mockResolvedValue({
            books: [],
            verifiedCompleteLibraryIds: new Set(["library-1"]),
        });
        mockAudiobookQueries({
            pruneRows: [{ id: "local-book", localCoverPath: null }],
        });

        const result = await service.syncMissing();

        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining(
                "Skipped pruning audiobooks because Audiobookshelf returned an empty listing",
            ),
        );
        expect(result.deleted).toBe(0);
    });

    it("rate-limits repeated empty-listing prune warnings for one hour", async () => {
        jest.useFakeTimers({
            now: new Date("2026-08-26T12:00:00.000Z"),
        });
        const service = new AudiobookCacheService();
        mockGetAudiobookListing.mockResolvedValue({
            books: [],
            verifiedCompleteLibraryIds: new Set(["library-1"]),
        });
        mockAudiobookQueries({
            pruneRows: [{ id: "local-book", localCoverPath: null }],
        });

        await service.syncMissing();

        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining(
                "Skipped pruning audiobooks because Audiobookshelf returned an empty listing",
            ),
        );

        await service.syncMissing();

        expect(logger.warn).toHaveBeenCalledTimes(1);

        jest.advanceTimersByTime(60 * 60 * 1000 + 1);
        await service.syncMissing();

        expect(logger.warn).toHaveBeenCalledTimes(2);
    });

    it("bounds prune warning rate-limit state to 100 keys", () => {
        const service = new AudiobookCacheService();
        let now = 0;
        jest.spyOn(Date, "now").mockImplementation(() => now++);

        for (let index = 0; index < 101; index++) {
            (service as any).warnRateLimited(
                `empty-library:library-${index}`,
                `warning ${index}`,
            );
        }

        const warnMap = (service as any).pruneWarnLastAt as Map<string, number>;
        expect(warnMap.size).toBeLessThanOrEqual(100);
        expect(warnMap.has("empty-library:library-0")).toBe(false);
        expect(warnMap.has("empty-library:library-100")).toBe(true);
    });

    it("fails closed when an incremental listing contains an item without an id", async () => {
        const service = new AudiobookCacheService();
        const currentBook = buildBook({ id: "current-book" });
        mockGetAudiobookListing.mockResolvedValue({
            books: [currentBook, {}],
            verifiedCompleteLibraryIds: new Set(["library-1"]),
        });
        mockAudiobookQueries({
            pruneRows: [{ id: "stale-book", localCoverPath: null }],
            cachedRows: [{ id: "current-book" }],
        });

        const result = await service.syncMissing();

        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            "Skipped pruning audiobooks because Audiobookshelf returned a malformed listing",
        );
        expect(result.deleted).toBe(0);
    });

    it("does not prune federated rows during an incremental cycle", async () => {
        const service = new AudiobookCacheService();
        const currentBook = buildBook({ id: "current-book" });
        mockGetAudiobookListing.mockResolvedValue({
            books: [currentBook],
            verifiedCompleteLibraryIds: new Set(["library-1"]),
        });
        mockAudiobookQueries({
            federatedRows: [
                {
                    id: "federated-book",
                    peerId: "peer-1",
                    localCoverPath: null,
                },
            ],
            cachedRows: [{ id: "current-book" }],
        });

        const result = await service.syncMissing();

        expect(prisma.audiobook.findMany).toHaveBeenCalledWith({
            where: {
                peerId: null,
                libraryId: { in: ["library-1"] },
                lastSyncedAt: { lt: expect.any(Date) },
            },
            select: { id: true, localCoverPath: true },
        });
        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(result.deleted).toBe(0);
    });

    it.each([
        { federationEnabled: false, writesTombstone: false },
        { federationEnabled: true, writesTombstone: true },
    ])(
        "writes incremental prune tombstones when federation enabled is $federationEnabled",
        async ({ federationEnabled, writesTombstone }) => {
            jest.useFakeTimers({
                now: new Date("2026-08-26T12:00:00.000Z"),
            });
            const service = new AudiobookCacheService();
            mockConfig.features.federation = federationEnabled;
            const currentBook = buildBook({ id: "current-book" });
            mockGetAudiobookListing.mockResolvedValue({
                books: [currentBook],
                verifiedCompleteLibraryIds: new Set(["library-1"]),
            });
            mockAudiobookQueries({
                pruneRows: [{ id: "stale-book", localCoverPath: null }],
                cachedRows: [{ id: "current-book", libraryId: "library-1" }],
            });

            const firstResult = await service.syncMissing();

            expect(firstResult.deleted).toBe(0);
            expect(
                transactionClient.federationTombstone.createMany,
            ).not.toHaveBeenCalled();

            jest.advanceTimersByTime(5 * 60 * 1000);
            const secondResult = await service.syncMissing();

            if (writesTombstone) {
                expect(
                    transactionClient.federationTombstone.createMany,
                ).toHaveBeenCalledWith({
                    data: [{ entityType: "audiobook", entityId: "stale-book" }],
                });
            } else {
                expect(
                    transactionClient.federationTombstone.createMany,
                ).not.toHaveBeenCalled();
            }
            expect(secondResult.deleted).toBe(1);
        },
    );

    it("keeps a stale cached audiobook that remains in the incremental listing", async () => {
        const service = new AudiobookCacheService();
        const listedBook = buildBook({ id: "listed-book" });
        mockGetAudiobookListing.mockResolvedValue({
            books: [listedBook],
            verifiedCompleteLibraryIds: new Set(["library-1"]),
        });
        mockAudiobookQueries({
            cachedRows: [
                {
                    id: "listed-book",
                    lastSyncedAt: new Date("2020-01-01T00:00:00.000Z"),
                },
            ],
        });

        const result = await service.syncMissing();

        expect(prisma.audiobook.upsert).not.toHaveBeenCalled();
        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(result).toEqual({
            synced: 0,
            failed: 0,
            skipped: 1,
            deleted: 0,
            errors: [],
        });
    });

    it("spares an absent row refreshed after the incremental prune cutoff", async () => {
        jest.useFakeTimers({
            now: new Date("2026-08-26T12:00:00.000Z"),
        });
        const service = new AudiobookCacheService();
        const pruneCutoff = new Date();
        const refreshedAt = new Date(pruneCutoff.getTime() + 500);
        const currentBook = buildBook({ id: "current-book" });
        mockGetAudiobookListing.mockImplementationOnce(async () => {
            jest.setSystemTime(new Date(pruneCutoff.getTime() + 1_000));
            return {
                books: [currentBook],
                verifiedCompleteLibraryIds: new Set(["library-1"]),
            };
        });
        mockAudiobookQueries({
            pruneRows: [
                {
                    id: "concurrently-refreshed-book",
                    localCoverPath: null,
                    lastSyncedAt: refreshedAt,
                },
            ],
            cachedRows: [{ id: "current-book" }],
        });

        const result = await service.syncMissing();

        expect(prisma.audiobook.findMany).toHaveBeenCalledWith({
            where: {
                peerId: null,
                libraryId: { in: ["library-1"] },
                lastSyncedAt: { lt: pruneCutoff },
            },
            select: { id: true, localCoverPath: true },
        });
        expect(transactionClient.audiobook.deleteMany).not.toHaveBeenCalled();
        expect(result.deleted).toBe(0);
    });

    it("records the error message when a missing audiobook fails to sync", async () => {
        const service = new AudiobookCacheService();

        const brokenBook = buildBook({
            id: "book-broken",
            media: {
                metadata: { title: "Broken Book" },
            },
        });
        mockGetAudiobookListing.mockResolvedValue({
            books: [brokenBook],
            verifiedCompleteLibraryIds: new Set(["library-1"]),
        });
        prisma.audiobook.upsert.mockRejectedValueOnce(
            new Error("db write failed"),
        );

        const result = await service.syncMissing();

        expect(result.failed).toBe(1);
        expect(result.errors[0]).toBe(
            "Failed to sync Broken Book: db write failed",
        );
        expect(mockGetAllAudiobooks).not.toHaveBeenCalled();
    });

    it("preserves stored sections on minified updates and creates them as unknown", async () => {
        const service = new AudiobookCacheService();
        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({
                id: "book-minified",
                media: {
                    duration: 3600,
                    numTracks: 1,
                    metadata: {
                        title: "Minified Book",
                        authorName: "Author A",
                    },
                },
            }),
        ]);

        await service.syncAll();

        const upsert = prisma.audiobook.upsert.mock.calls[0][0];
        expect(upsert.update).not.toHaveProperty("sections");
        expect(upsert.create.sections).toBe(Prisma.DbNull);
    });

    it.each([
        {
            name: "the saved pair when both sources are complete",
            saved: { url: "https://saved.example/", apiKey: "saved-key" },
            expected: { origin: "https://saved.example", apiKey: "saved-key" },
        },
        {
            name: "the environment pair with only the default saved URL",
            saved: { url: "http://localhost:13378", apiKey: null },
            expected: { origin: "https://env.example", apiKey: "env-key" },
        },
        {
            name: "the environment pair with another saved URL and no saved key",
            saved: { url: "https://saved.example", apiKey: null },
            expected: { origin: "https://env.example", apiKey: "env-key" },
        },
        {
            name: "the environment pair with a saved key and no saved URL",
            saved: { url: null, apiKey: "saved-key" },
            expected: { origin: "https://env.example", apiKey: "env-key" },
        },
    ])("downloads covers with $name", async ({ saved, expected }) => {
        mockConfig.audiobookshelf = {
            url: "https://env.example/",
            apiKey: "env-key",
        };
        mockGetSystemSettings.mockResolvedValue({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: saved.url,
            audiobookshelfApiKey: saved.apiKey,
        });
        mockGetAllAudiobooks.mockResolvedValue([buildBook()]);

        await new AudiobookCacheService().syncAll();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(
            `${expected.origin}/api/items/book-1/cover`,
            expect.objectContaining({
                headers: { Authorization: `Bearer ${expected.apiKey}` },
            }),
        );
        expect(
            prisma.audiobook.upsert.mock.calls[0][0].create.localCoverPath,
        ).toBe("/srv/music/cover-cache/audiobooks/book-1.jpg");
    });

    it("keeps the URL and key of one pair when the settings change during a download", async () => {
        mockGetSystemSettings
            .mockResolvedValueOnce({
                audiobookshelfEnabled: true,
                audiobookshelfUrl: "https://first.example",
                audiobookshelfApiKey: "first-key",
            })
            .mockResolvedValue({
                audiobookshelfEnabled: true,
                audiobookshelfUrl: "https://second.example",
                audiobookshelfApiKey: "second-key",
            });
        mockGetAllAudiobooks.mockResolvedValue([buildBook()]);

        await new AudiobookCacheService().syncAll();

        expect(fetchMock).toHaveBeenCalledWith(
            "https://first.example/api/items/book-1/cover",
            expect.objectContaining({
                headers: { Authorization: "Bearer first-key" },
            }),
        );
    });

    it("syncs without a cover request while Audiobookshelf is disabled", async () => {
        mockConfig.audiobookshelf = {
            url: "https://env.example",
            apiKey: "env-key",
        };
        mockGetSystemSettings.mockResolvedValue({
            audiobookshelfEnabled: false,
            audiobookshelfUrl: "https://saved.example",
            audiobookshelfApiKey: "saved-key",
        });
        mockGetAllAudiobooks.mockResolvedValue([buildBook()]);

        const result = await new AudiobookCacheService().syncAll();

        expect(result).toEqual(
            expect.objectContaining({ synced: 1, failed: 0 }),
        );
        expect(fetchMock).not.toHaveBeenCalled();
        const upsert = prisma.audiobook.upsert.mock.calls[0][0];
        expect(upsert.create.localCoverPath).toBeNull();
        expect(upsert.update.localCoverPath).toBeUndefined();
    });

    it("passes a timeout AbortSignal when downloading a cover", async () => {
        const service = new AudiobookCacheService();
        (service as any).coverCacheAvailable = true;

        await (service as any).downloadCover("book-timeout", {
            url: "http://abs.local/timeout.jpg",
            apiKey: "api-key",
        });

        expect(fetchMock).toHaveBeenCalledWith(
            "http://abs.local/timeout.jpg",
            expect.objectContaining({
                signal: expect.any(AbortSignal),
            }),
        );
    });

    it("continues syncing when cover cache directory is unavailable", async () => {
        const service = new AudiobookCacheService();
        fsPromises.mkdir.mockRejectedValueOnce(new Error("EACCES"));
        mockGetAllAudiobooks.mockResolvedValue([
            buildBook({ id: "book-nocache" }),
        ]);

        const result = await service.syncAll();

        expect(result.synced).toBe(1);
        expect(result.failed).toBe(0);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining("Cover cache directory unavailable"),
        );
    });

    it("rethrows syncAll fatal failures", async () => {
        const service = new AudiobookCacheService();
        mockGetAllAudiobooks.mockRejectedValueOnce(
            new Error("upstream failure"),
        );

        await expect(service.syncAll()).rejects.toThrow("upstream failure");
        expect(logger.error).toHaveBeenCalledWith(
            " Audiobook sync failed:",
            expect.any(Error),
        );
    });

    it("skips a single audiobook when title is missing", async () => {
        const service = new AudiobookCacheService();

        await (service as any).syncAudiobook({
            id: "missing-title-book",
            media: { metadata: {} },
        });

        expect(prisma.audiobook.upsert).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining("missing title"),
        );
    });

    it.each([
        ["are missing", async () => ({})],
        [
            "are unreadable",
            async () => {
                throw new Error("settings failed");
            },
        ],
    ])(
        "syncs without a cover request when the settings %s and no environment pair exists",
        async (_name, readSettings) => {
            mockGetSystemSettings.mockImplementation(readSettings);
            mockGetAllAudiobooks.mockResolvedValue([buildBook()]);

            const result = await new AudiobookCacheService().syncAll();

            expect(result).toEqual(
                expect.objectContaining({ synced: 1, failed: 0 }),
            );
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );

    it("skips cover download and caching for a traversal-bearing audiobook id", async () => {
        const service = new AudiobookCacheService();
        mockGetAllAudiobooks.mockResolvedValue([buildBook({ id: "../../me" })]);

        const result = await service.syncAll();

        expect(result).toEqual({
            synced: 1,
            failed: 0,
            skipped: 0,
            deleted: 0,
            errors: [],
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(fsPromises.writeFile).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({ coverPath: "items/../../me/cover" }),
        );
        expect(prisma.audiobook.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    id: "../../me",
                    localCoverPath: null,
                }),
            }),
        );
    });

    it.each(["./victim", "..%2Fx"])(
        "does not write a cover for unsafe audiobook id %s",
        async (audiobookId) => {
            const service = new AudiobookCacheService();
            (service as any).coverCacheAvailable = true;

            await expect(
                (service as any).downloadCover(audiobookId, {
                    url: "http://abs.local/cover.jpg",
                    apiKey: "api-key",
                }),
            ).resolves.toBeNull();
            expect(fetchMock).not.toHaveBeenCalled();
            expect(fsPromises.writeFile).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledWith(
                "Skipped audiobook cover operation for unsafe audiobook id",
                { audiobookId },
            );
        },
    );

    it.each(["./victim", "..%2Fx"])(
        "does not unlink a fallback cover for unsafe audiobook id %s",
        async (audiobookId) => {
            const service = new AudiobookCacheService();
            mockGetAllAudiobooks.mockResolvedValue([
                buildBook({ id: "current-book" }),
            ]);
            mockAudiobookQueries({
                pruneRows: [{ id: audiobookId, localCoverPath: null }],
            });

            await expect(service.syncAll()).resolves.toEqual(
                expect.objectContaining({ deleted: 1 }),
            );
            expect(fsPromises.unlink).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledWith(
                "Skipped audiobook cover operation for unsafe audiobook id",
                { audiobookId },
            );
        },
    );

    it("round-trips a normal ABS id through cover write and unlink fallback", async () => {
        const service = new AudiobookCacheService();
        const audiobookId = "abs_book-1.2";
        const expectedPath = path.join(
            "/srv/music",
            "cover-cache",
            "audiobooks",
            `${audiobookId}.jpg`,
        );
        (service as any).coverCacheAvailable = true;

        await expect(
            (service as any).downloadCover(audiobookId, {
                url: "http://abs.local/cover.jpg",
                apiKey: "api-key",
            }),
        ).resolves.toBe(expectedPath);
        await (service as any).unlinkAudiobookCover({
            id: audiobookId,
            localCoverPath: null,
        });

        expect(fsPromises.writeFile).toHaveBeenCalledWith(
            expectedPath,
            expect.any(Buffer),
        );
        expect(fsPromises.unlink).toHaveBeenCalledWith(expectedPath);
    });

    it("handles cover downloads for unavailable cache, HTTP failures, and success", async () => {
        const service = new AudiobookCacheService();
        const source = { url: "http://abs.local/a.jpg", apiKey: "api-key" };

        await expect(
            (service as any).downloadCover("book-a", source),
        ).resolves.toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();

        (service as any).coverCacheAvailable = true;

        const cancel = jest.fn().mockResolvedValue(undefined);
        fetchMock.mockResolvedValueOnce({
            ok: false,
            status: 403,
            statusText: "Forbidden",
            body: { cancel },
        });
        await expect(
            (service as any).downloadCover("book-c", source),
        ).resolves.toBeNull();
        expect(cancel).toHaveBeenCalledTimes(1);

        fetchMock.mockResolvedValueOnce(
            new Response(new Uint8Array(16), { status: 200 }),
        );

        const savedPath = await (service as any).downloadCover(
            "book-d",
            source,
        );

        expect(savedPath).toBe(
            path.join("/srv/music", "cover-cache", "audiobooks", "book-d.jpg"),
        );
        expect(fsPromises.writeFile).toHaveBeenCalledWith(
            path.join("/srv/music", "cover-cache", "audiobooks", "book-d.jpg"),
            expect.any(Buffer),
        );
    });

    it("rejects a declared oversized cover and cancels its body", async () => {
        const service = new AudiobookCacheService();
        (service as any).coverCacheAvailable = true;
        const cancel = jest.fn();
        const body = new ReadableStream({ cancel });
        fetchMock.mockResolvedValueOnce(
            new Response(body, {
                status: 200,
                headers: {
                    "content-length": String(MAX_EXTERNAL_IMAGE_BYTES + 1),
                },
            }),
        );

        const savedPath = await (service as any).downloadCover(
            "book-oversized",
            {
                url: "http://abs.local/oversized.jpg",
                apiKey: "api-key",
            },
        );

        expect(savedPath).toBeNull();
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(fsPromises.writeFile).not.toHaveBeenCalled();
    });

    it("returns fresh cache immediately and refreshes stale cache when needed", async () => {
        const service = new AudiobookCacheService();
        const freshRecord = {
            id: "book-fresh",
            lastSyncedAt: new Date(),
        };
        prisma.audiobook.findUnique.mockResolvedValueOnce(freshRecord);

        const fresh = await service.getAudiobook("book-fresh");
        expect(fresh).toBe(freshRecord);
        expect(mockGetAudiobook).not.toHaveBeenCalled();

        const staleRecord = {
            id: "book-stale",
            lastSyncedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
        };
        prisma.audiobook.findUnique
            .mockResolvedValueOnce(staleRecord)
            .mockResolvedValueOnce({
                id: "book-stale",
                title: "Refreshed",
                lastSyncedAt: new Date(),
            });
        mockGetAudiobook.mockResolvedValueOnce(buildBook({ id: "book-stale" }));

        const refreshed = await service.getAudiobook("book-stale");
        expect(mockGetAudiobook).toHaveBeenCalledWith("book-stale");
        expect(prisma.audiobook.upsert).toHaveBeenCalled();
        expect(refreshed).toEqual(
            expect.objectContaining({ title: "Refreshed" }),
        );
    });

    it("refreshes a fresh cache row whose sections are still unknown", async () => {
        const service = new AudiobookCacheService();
        const unknownSectionsRecord = {
            id: "book-unknown-sections",
            sections: null,
            lastSyncedAt: new Date(),
        };
        const refreshedRecord = {
            id: "book-unknown-sections",
            title: "Refreshed",
            sections: {
                kind: "chapters",
                sections: [
                    { index: 0, title: "Opening", startSeconds: 0 },
                    { index: 1, title: "Closing", startSeconds: 1800 },
                ],
            },
            lastSyncedAt: new Date(),
        };
        prisma.audiobook.findUnique
            .mockResolvedValueOnce(unknownSectionsRecord)
            .mockResolvedValueOnce(refreshedRecord);
        mockGetAudiobook.mockResolvedValueOnce(
            buildBook({ id: "book-unknown-sections" }),
        );

        const result = await service.getAudiobook("book-unknown-sections");

        expect(mockGetAudiobook).toHaveBeenCalledTimes(1);
        expect(mockGetAudiobook).toHaveBeenCalledWith("book-unknown-sections");
        expect(prisma.audiobook.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    sections: {
                        kind: "chapters",
                        sections: [
                            { index: 0, title: "Opening", startSeconds: 0 },
                            {
                                index: 1,
                                title: "Closing",
                                startSeconds: 1800,
                            },
                        ],
                    },
                }),
            }),
        );
        expect(result).toBe(refreshedRecord);
    });

    it("falls back to stale cache when refresh fails and throws when no cache exists", async () => {
        const service = new AudiobookCacheService();
        const staleRecord = {
            id: "book-stale-fallback",
            lastSyncedAt: new Date(Date.now() - 9 * 24 * 60 * 60 * 1000),
        };
        prisma.audiobook.findUnique.mockResolvedValueOnce(staleRecord);
        mockGetAudiobook.mockRejectedValueOnce(new Error("network down"));

        const staleResult = await service.getAudiobook("book-stale-fallback");
        expect(staleResult).toBe(staleRecord);

        prisma.audiobook.findUnique.mockResolvedValueOnce(null);
        mockGetAudiobook.mockRejectedValueOnce(new Error("not reachable"));

        await expect(service.getAudiobook("book-missing")).rejects.toThrow(
            "Audiobook not found in cache and sync failed: not reachable",
        );
    });

    it("cleans orphaned local covers and tolerates read failures", async () => {
        const service = new AudiobookCacheService();

        fsPromises.mkdir.mockRejectedValueOnce(new Error("mkdir denied"));
        await expect(service.cleanupOrphanedCovers()).resolves.toBe(0);

        fsPromises.mkdir.mockResolvedValue(undefined);
        prisma.audiobook.findMany.mockResolvedValueOnce([
            {
                localCoverPath: path.join(
                    "/srv/music",
                    "cover-cache",
                    "audiobooks",
                    "keep.jpg",
                ),
            },
            { localCoverPath: null },
        ]);
        fsPromises.readdir.mockResolvedValueOnce(["keep.jpg", "orphan.jpg"]);

        await expect(service.cleanupOrphanedCovers()).resolves.toBe(1);
        expect(fsPromises.unlink).toHaveBeenCalledWith(
            path.join("/srv/music", "cover-cache", "audiobooks", "orphan.jpg"),
        );

        prisma.audiobook.findMany.mockResolvedValueOnce([]);
        fsPromises.readdir.mockRejectedValueOnce(new Error("readdir failed"));
        await expect(service.cleanupOrphanedCovers()).resolves.toBe(0);
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining("Failed to read cover cache directory"),
        );
    });
});
