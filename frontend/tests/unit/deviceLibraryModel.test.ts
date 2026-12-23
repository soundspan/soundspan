import assert from "node:assert/strict";
import test from "node:test";
import {
    describeFileProblem,
    groupSavedAlbums,
    playableTracks,
    summarizeSaveProgress,
} from "../../features/device-library/deviceLibraryModel";
import { makeFile, makeTrack, makeTransfer } from "../fixtures/deviceLibrary";

const ids = (rows: readonly { trackId: string }[]) =>
    rows.map((row) => row.trackId);

test("albums keep their track order, and the newest album comes first", () => {
    const other = { id: "other", title: "Other" };
    const albums = groupSavedAlbums([
        makeFile({ trackId: "b", albumOrder: 2, savedAt: 1 }),
        makeFile({ trackId: "extra", savedAt: 2 }),
        makeFile({ trackId: "a", albumOrder: 1, savedAt: 3 }),
        makeFile({
            trackId: "x",
            savedAt: 9,
            track: makeTrack("x", { album: other }),
        }),
    ]);
    assert.deepEqual(
        albums.map((album) => [album.title, ids(album.files)]),
        [
            ["Other", ["x"]],
            ["Album", ["a", "b", "extra"]],
        ],
    );
    assert.equal(albums[1].byteLength, 30);
});

test("a missing file is named and never offered for playback", () => {
    const missing = makeFile({ trackId: "gone", isMissing: true });
    const removed = makeFile({ trackId: "old", libraryStatus: "removed" });
    assert.match(describeFileProblem(missing) ?? "", /^Missing/);
    assert.match(describeFileProblem(removed) ?? "", /library/);
    assert.equal(describeFileProblem(makeFile()), null);
    assert.deepEqual(
        playableTracks([missing, removed]).map((track) => track.id),
        ["old"],
    );
});

test("save progress counts only complete files of local tracks", () => {
    const tracks = [
        makeTrack("a"),
        makeTrack("b"),
        makeTrack("t", { streamSource: "tidal", tidalTrackId: 7 }),
    ];
    const a = makeFile({ trackId: "a" });
    const b = makeFile({ trackId: "b" });
    const summarize = (...args: Parameters<typeof summarizeSaveProgress>) =>
        summarizeSaveProgress(...args).status;
    assert.equal(summarize(tracks, [], []), "none");
    assert.equal(summarize(tracks, [a], []), "partial");
    assert.equal(
        summarize(tracks, [a, { ...b, isMissing: true }], []),
        "partial",
    );
    assert.equal(summarize(tracks, [a, b], []), "saved");
    assert.equal(
        summarize(tracks, [a], [makeTransfer({ trackId: "b" })]),
        "saving",
    );
    assert.equal(summarize([tracks[2]], [], []), "unavailable");
});
