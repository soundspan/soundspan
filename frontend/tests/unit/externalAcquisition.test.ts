import assert from "node:assert/strict";
import test from "node:test";
import {
    albumAcquisitionKind,
    songDownload,
} from "../../features/search/externalAcquisition";

const none = {
    downloadsEnabled: false,
    tidalDownloadsEnabled: false,
    requestsEnabled: false,
};
const admin = { ...none, downloadsEnabled: true, tidalDownloadsEnabled: true };
const member = { ...none, requestsEnabled: true };
const song = {
    type: "track" as const,
    name: "Song",
    tidalTrackId: 7,
    youtubeVideoId: "v7",
};

test("admins download, members request, others do neither", () => {
    assert.equal(albumAcquisitionKind(admin), "download-album");
    assert.equal(albumAcquisitionKind(member), "request-album");
    assert.equal(albumAcquisitionKind(none), null);
});

test("a single song downloads from TIDAL first, and only for admins", () => {
    assert.equal(songDownload(song, null, admin)?.kind, "download-tidal");
    assert.equal(
        songDownload(song, null, { ...admin, tidalDownloadsEnabled: false })
            ?.kind,
        "download-youtube",
    );
    assert.equal(songDownload(song, null, member), null);
});

test("a song that was matched by text can be downloaded too", () => {
    const match = {
        source: "youtube" as const,
        youtubeVideoId: "v9",
        isSameRecording: true,
    };
    const plain = { type: "track" as const, name: "Song" };
    assert.deepEqual(songDownload(plain, match, admin), {
        kind: "download-youtube",
        videoId: "v9",
        title: "Song",
    });
    assert.equal(songDownload(plain, null, admin), null);
});

test("a loose match can play but is never downloaded", () => {
    const match = { source: "tidal" as const, tidalTrackId: 9 };
    const plain = { type: "track" as const, name: "Song" };
    assert.equal(songDownload(plain, match, admin), null);
});
