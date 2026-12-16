jest.mock("../../config", () => ({
    config: { music: { transcodeCachePath: "/tmp/soundspan-test-cache" } },
}));

jest.mock("../../utils/logger", () => ({
    logger: { child: () => ({ warn: jest.fn() }) },
}));

jest.mock("../../utils/db", () => ({ prisma: {} }));

const mockRecomputeAlbumLoudness = jest.fn();
jest.mock("../albumLoudness", () => ({
    recomputeAlbumLoudness: mockRecomputeAlbumLoudness,
}));

import { promises as fs } from "fs";
import {
    applyTrackReplacement,
    removeReplacementCacheFiles,
} from "../trackReplacement";

describe("track replacement", () => {
    it("unlinks only owned cache filenames after commit", async () => {
        const remove = jest.spyOn(fs, "unlink").mockResolvedValue(undefined);
        try {
            await removeReplacementCacheFiles([
                "current-123.mp3",
                "peer-456.audio",
                "../outside.mp3",
                "nested/path.audio",
                "unrelated.txt",
            ]);
            expect(remove.mock.calls).toEqual([
                ["/tmp/soundspan-test-cache/current-123.mp3"],
                ["/tmp/soundspan-test-cache/peer-456.audio"],
            ]);
        } finally {
            remove.mockRestore();
        }
    });
    it("clears stale track and album loudness with the other derived state", async () => {
        const trackState = {
            id: "track-1",
            albumId: "album-1",
            loudnessLufs: -24,
            truePeakDb: -8,
        };
        const transaction = {
            track: {
                findUnique: jest.fn(async () => ({
                    albumId: trackState.albumId,
                })),
                updateMany: jest.fn(async ({ data }) => {
                    Object.assign(trackState, data);
                    return { count: 1 };
                }),
            },
            trackEmbedding: {
                deleteMany: jest.fn(async () => ({ count: 1 })),
            },
            transcodedFile: {
                findMany: jest.fn(async () => [{ cachePath: "track.opus" }]),
                deleteMany: jest.fn(async () => ({ count: 1 })),
            },
        };

        await expect(
            applyTrackReplacement(transaction as never, "track-1"),
        ).resolves.toEqual(["track.opus"]);

        expect(trackState).toEqual(
            expect.objectContaining({
                loudnessLufs: null,
                truePeakDb: null,
            }),
        );
        expect(mockRecomputeAlbumLoudness).toHaveBeenCalledWith(transaction, [
            "album-1",
            "album-1",
        ]);
    });
});
