import {
    downloadAlbumBatch,
    type AlbumBatchSearch,
    type AlbumFolderDownloadDependencies,
} from "../albumFolderDownload";

function matchedTrack(
    title: string,
    index: number,
    overrides: Record<string, unknown> = {},
): AlbumBatchSearch {
    const folderMatch = {
        username: "album-peer",
        filename: `${String(index).padStart(2, "0")} - ${title}.flac`,
        fullPath: `Music/Artist/Artist - Album (2001)/${String(index).padStart(2, "0")} - ${title}.flac`,
        size: 20_000_000,
        bitRate: 1_000,
        quality: "FLAC",
        score: 180,
        slots: true,
        speed: 1_500_000,
        ...overrides,
    };
    return {
        track: { artist: "Artist", title, album: "Album", year: 2001 },
        result: {
            found: true,
            bestMatch: folderMatch,
            allMatches: [folderMatch],
        },
    };
}

function dependencies(): AlbumFolderDownloadDependencies {
    return {
        downloadWithRetry: jest.fn().mockResolvedValue({
            success: true,
            filePath: "/music/download.flac",
        }),
        recordDecision: jest.fn(),
    };
}

describe("Soulseek album folder download orchestration", () => {
    it("retains a successful transfer alongside a refused search", async () => {
        const refused: AlbumBatchSearch = {
            track: { artist: "Artist", title: "Busy", album: "Album" },
            result: { found: false, bestMatch: null, allMatches: [] },
            searchError: "Soulseek search queue is full",
            searchFailure: "capacity",
        };
        const result = await downloadAlbumBatch(
            [refused, matchedTrack("Hit", 2)],
            2,
            dependencies(),
        );
        expect(result.successful).toBe(1);
        expect(result.failed).toBe(1);
        expect(result.outcomes[0]).toMatchObject({ searchFailure: "capacity" });
        expect(result.incompleteSearch).toBeUndefined();
    });

    it("reads mixed track candidates only when a download slot is available", async () => {
        const deps = dependencies();
        const inspected: string[] = [];
        const searches = ["First", "Second", "Third"].map((title, index) => {
            const search = matchedTrack(title, index + 1);
            search.track.album = title;
            const matches = search.result.allMatches;
            Object.defineProperty(search.result, "allMatches", {
                get: () => {
                    inspected.push(title);
                    return matches;
                },
            });
            return search;
        });
        let finish!: () => void;
        const pending = new Promise<void>((resolve) => {
            finish = resolve;
        });
        deps.downloadWithRetry = jest.fn(async ({ title }) => {
            await pending;
            return { success: true, filePath: "/" + title };
        });
        const result = downloadAlbumBatch(searches, 2, deps);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const beforeSlot = inspected.slice();
        finish();
        expect((await result).files).toEqual(["/First", "/Second", "/Third"]);
        expect(beforeSlot).toEqual(["First", "Second"]);
    });

    it.each([0, 1.5, 11, Number.NaN, Number.POSITIVE_INFINITY])(
        "rejects invalid concurrency %s before attempting a transfer",
        async (concurrency) => {
            const deps = dependencies();
            await expect(
                downloadAlbumBatch(
                    [matchedTrack("Only", 1)],
                    concurrency,
                    deps,
                ),
            ).rejects.toBeInstanceOf(RangeError);
            expect(deps.downloadWithRetry).not.toHaveBeenCalled();
        },
    );

    it("keeps duplicates in request order when the second transfer finishes first", async () => {
        const deps = dependencies();
        let finishFirst!: () => void;
        const first = new Promise<void>((resolve) => {
            finishFirst = resolve;
        });
        deps.downloadWithRetry = jest
            .fn()
            .mockImplementationOnce(async () => {
                await first;
                return { success: true, filePath: "/first" };
            })
            .mockImplementationOnce(async () => {
                setImmediate(finishFirst);
                return { success: false, error: "offline" };
            });
        const tracks = [matchedTrack("Same", 1), matchedTrack("Same", 2)];

        await expect(downloadAlbumBatch(tracks, 2, deps)).resolves.toEqual({
            successful: 1,
            failed: 1,
            files: ["/first"],
            errors: ["Artist - Same: offline"],
            outcomes: [
                { success: true, file: "/first" },
                { success: false, error: "Artist - Same: offline" },
            ],
        });
    });

    it("keeps sibling results when a download rejects or has no file", async () => {
        const deps = dependencies();
        deps.downloadWithRetry = jest
            .fn()
            .mockRejectedValueOnce(new Error("private peer detail"))
            .mockResolvedValueOnce({ success: true })
            .mockResolvedValueOnce({ success: true, filePath: "/third" });
        const tracks = ["A", "B", "C"].map((title, i) =>
            matchedTrack(title, i + 1),
        );
        const errors = [
            "Artist - A: Soulseek download failed",
            "Artist - B: Unknown error",
        ];

        await expect(downloadAlbumBatch(tracks, 1, deps)).resolves.toEqual({
            successful: 1,
            failed: 2,
            files: ["/third"],
            errors,
            outcomes: [
                { success: false, error: errors[0] },
                { success: false, error: errors[1] },
                { success: true, file: "/third" },
            ],
        });
    });

    it("returns an empty batch without starting downloads", async () => {
        const deps = dependencies();
        await expect(downloadAlbumBatch([], 2, deps)).resolves.toEqual({
            successful: 0,
            failed: 0,
            files: [],
            errors: [],
            outcomes: [],
        });
        expect(deps.downloadWithRetry).not.toHaveBeenCalled();
    });

    it("selects one coherent peer folder for an album-shaped batch", async () => {
        const searches = [
            matchedTrack("Opening", 1),
            matchedTrack("Middle", 2),
            matchedTrack("Finale", 3),
        ];
        const deps = dependencies();

        const result = await downloadAlbumBatch(searches, 2, deps);

        expect(result).toEqual({
            successful: 3,
            failed: 0,
            outcomes: searches.map(() => ({
                success: true,
                file: "/music/download.flac",
            })),
            files: [
                "/music/download.flac",
                "/music/download.flac",
                "/music/download.flac",
            ],
            errors: [],
        });
        expect(deps.recordDecision).toHaveBeenCalledWith(
            expect.objectContaining({
                outcome: "folder_selected",
                username: "album-peer",
                folderName: "Artist - Album (2001)",
                candidateCount: 1,
            }),
        );
        expect(
            (deps.recordDecision as jest.Mock).mock.calls[0][0],
        ).not.toHaveProperty("folderPath");
        expect(deps.downloadWithRetry).toHaveBeenCalledTimes(3);
    });

    it("does not treat several files from one search as album coverage", async () => {
        const first = matchedTrack("Opening", 1);
        first.result.allMatches.push(
            {
                ...first.result.allMatches[0],
                filename: "02 - Unrequested.flac",
                fullPath:
                    "Music/Artist/Artist - Album (2001)/02 - Unrequested.flac",
            },
            {
                ...first.result.allMatches[0],
                filename: "03 - Also Unrequested.flac",
                fullPath:
                    "Music/Artist/Artist - Album (2001)/03 - Also Unrequested.flac",
            },
        );
        const searches = [
            first,
            {
                track: { artist: "Artist", title: "Middle", album: "Album" },
                result: { found: false, bestMatch: null, allMatches: [] },
            },
            {
                track: { artist: "Artist", title: "Finale", album: "Album" },
                result: { found: false, bestMatch: null, allMatches: [] },
            },
        ] satisfies AlbumBatchSearch[];
        const deps = dependencies();

        await downloadAlbumBatch(searches, 2, deps);

        expect(deps.recordDecision).toHaveBeenCalledWith(
            expect.objectContaining({
                outcome: "per_track_fallback",
                coherenceScore: expect.any(Number),
            }),
        );
    });

    it("falls back to the unchanged per-track ordering below threshold", async () => {
        const searches = [
            matchedTrack("Opening", 1, { slots: false, speed: 10 }),
            {
                track: {
                    artist: "Artist",
                    title: "Missing",
                    album: "Album",
                    year: 2001,
                },
                result: { found: false, bestMatch: null, allMatches: [] },
            },
            {
                ...matchedTrack("Other", 3, {
                    username: "other-peer",
                    fullPath: "Music/Other/Loose/03 - Other.mp3",
                    filename: "03 - Other.mp3",
                    slots: false,
                    speed: 10,
                }),
            },
        ] satisfies AlbumBatchSearch[];
        const deps = dependencies();

        const result = await downloadAlbumBatch(searches, 2, deps);

        expect(deps.recordDecision).toHaveBeenCalledWith(
            expect.objectContaining({
                outcome: "per_track_fallback",
                coherenceScore: expect.any(Number),
            }),
        );
        expect(
            (deps.recordDecision as jest.Mock).mock.calls[0][0].coherenceScore,
        ).toBeGreaterThan(0);
        expect(result.failed).toBe(1);
        expect(result.errors).toEqual([
            "Artist - Missing: No match found on Soulseek",
        ]);
    });

    it("retries a failed folder track through the next per-track candidate", async () => {
        const searches = [
            matchedTrack("Opening", 1),
            matchedTrack("Middle", 2),
        ];
        const nextPeer = {
            ...searches[0].result.allMatches[0],
            username: "next-peer",
            fullPath: "Music/Elsewhere/01 - Opening.flac",
        };
        searches[0].result.allMatches.push(nextPeer);
        const deps = dependencies();
        (deps.downloadWithRetry as jest.Mock).mockImplementation(
            async (_track, matches) => {
                if (_track.title === "Opening") {
                    expect(
                        matches.map(
                            (match: { username: string }) => match.username,
                        ),
                    ).toEqual(["album-peer", "next-peer"]);
                }
                return {
                    success: true,
                    filePath: `/music/${_track.title}.flac`,
                };
            },
        );

        await expect(
            downloadAlbumBatch(searches, 1, deps),
        ).resolves.toMatchObject({
            successful: 2,
            failed: 0,
        });
    });

    it("does not enter the folder decision path for one track", async () => {
        const deps = dependencies();

        await downloadAlbumBatch([matchedTrack("Only", 1)], 1, deps);

        expect(deps.recordDecision).not.toHaveBeenCalled();
        expect(deps.downloadWithRetry).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Only" }),
            expect.any(Array),
        );
    });
});
