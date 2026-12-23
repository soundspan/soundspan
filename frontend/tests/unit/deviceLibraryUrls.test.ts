import assert from "node:assert/strict";
import test from "node:test";
import {
    DeviceFileUrls,
    findPlayableFile,
} from "../../lib/deviceLibrary/fileUrls";
import type { SavedFile } from "../../lib/deviceLibrary/types";
import { makeFile, makeTrack } from "../fixtures/deviceLibrary";

function setUp(files: SavedFile[]) {
    const live = new Set<string>();
    const missing: string[] = [];
    let created = 0;
    const urls = new DeviceFileUrls({
        listFiles: () => files,
        readFile: async (file) =>
            file.trackId === "lost" ? null : new Blob(["audio"]),
        onMissing: (file) => missing.push(file.trackId),
        createUrl: () => {
            const url = `blob:${++created}`;
            live.add(url);
            return url;
        },
        revokeUrl: (url) => assert.equal(live.delete(url), true),
    });
    const prepare = async (trackId: string) =>
        (await urls.prepare(trackId))?.url;
    return { urls, live, missing, prepare };
}

const library = ["a", "b", "c", "lost"].map((trackId) => makeFile({ trackId }));

test("load and preload of a track share one URL", async () => {
    const { urls, live, prepare } = setUp(library);
    assert.equal(urls.lookup("a").status, "pending");
    urls.hold("next", "a");
    const [first, second] = await Promise.all([prepare("a"), prepare("a")]);
    assert.equal(first, second);
    urls.hold("preloaded", "a");
    urls.hold("next", null);
    urls.hold("current", "a");
    assert.equal(await prepare("a"), first);
    const lookup = urls.lookup("a");
    assert.equal(lookup.status === "ready" && lookup.source.format, "mp3");
    assert.equal(live.size, 1);
});

test("a URL lives while the engine holds it and not longer", async () => {
    const { urls, live, prepare } = setUp(library);
    urls.hold("current", "a");
    const a = await prepare("a");
    urls.hold("loaded", "a");
    urls.hold("next", "b");
    const b = await prepare("b");
    urls.hold("preloaded", "b");

    urls.hold("current", "b");
    urls.hold("next", "c");
    assert.deepEqual([...live], [a, b]);
    urls.hold("loaded", "b");
    assert.deepEqual([...live], [b]);
    urls.close();
    assert.equal(live.size, 0);
});

test("a removed copy finishes in the engine but is not chosen again", async () => {
    const files = [makeFile({ trackId: "a", fileId: "old" })];
    const { urls, live, missing, prepare } = setUp(files);
    urls.hold("next", "a");
    const old = await prepare("a");
    urls.hold("preloaded", "a");
    files.length = 0;
    assert.equal(urls.lookup("a").status, "none");
    assert.equal(await prepare("a"), undefined);
    assert.deepEqual([...live], [old]);

    // Saved again: the new file gets its own URL, and the old one stays valid.
    files.push(makeFile({ trackId: "a", fileId: "new" }));
    assert.equal(urls.lookup("a").status, "pending");
    const fresh = await prepare("a");
    assert.notEqual(fresh, old);
    assert.deepEqual([...live], [old, fresh]);
    urls.hold("next", null);
    urls.hold("preloaded", null);
    assert.equal(live.size, 0);
    assert.deepEqual(missing, []);
});

test("a removed copy that breaks in the engine still counts as a copy", async () => {
    const files = [makeFile({ trackId: "a", fileId: "old" })];
    const { urls, missing, prepare } = setUp(files);
    urls.hold("current", "a");
    await prepare("a");
    urls.hold("loaded", "a");
    files[0] = makeFile({ trackId: "a", fileId: "new" });
    assert.equal(urls.reject("a"), true);
    // The failure says nothing about the new file.
    assert.deepEqual(missing, []);
    assert.equal(urls.lookup("a").status, "pending");
    assert.equal(urls.reject("a"), false);
});

test("a file removed during its read is not offered", async () => {
    const files = [makeFile({ trackId: "a" })];
    const { urls, live, missing } = setUp(files);
    urls.hold("current", "a");
    const pending = urls.prepare("a");
    files.length = 0;
    assert.equal(await pending, null);
    assert.equal(live.size, 0);
    assert.deepEqual(missing, []);
});

test("a copy names its own bitrate", async () => {
    const track = makeTrack("a", { duration: 100 });
    for (const [fields, expected] of [
        [{ quality: "low" }, 128],
        [{ quality: "original", byteLength: 11_250_000 }, 900],
        [{ quality: "original", track: { ...track, duration: 0 } }, null],
    ] as const) {
        const { urls } = setUp([makeFile({ trackId: "a", track, ...fields })]);
        urls.hold("current", "a");
        assert.equal((await urls.prepare("a"))?.bitrateKbps, expected);
    }
});

test("a skipped track leaves no URL behind", async () => {
    const { urls, live } = setUp(library);
    urls.hold("current", "a");
    const pending = urls.prepare("a");
    urls.hold("current", "b");
    assert.equal(await pending, null);
    assert.equal(live.size, 0);
});

test("a lost or unplayable copy is reported once and no longer offered", async () => {
    const { urls, live, missing } = setUp(library);
    urls.hold("current", "lost");
    assert.equal(await urls.prepare("lost"), null);
    assert.equal(urls.lookup("lost").status, "none");

    urls.hold("current", "a");
    await urls.prepare("a");
    urls.hold("loaded", "a");
    assert.equal(urls.reject("a"), true);
    assert.equal(urls.lookup("a").status, "none");
    assert.equal(live.size, 1);
    urls.hold("current", "b");
    urls.hold("loaded", null);
    assert.equal(live.size, 0);
    assert.deepEqual(missing, ["lost", "a"]);
    assert.equal(urls.reject("b"), false);
});

test("a read that outlives its account serves nothing", async () => {
    const { urls, live } = setUp(library);
    urls.hold("current", "a");
    const pending = urls.prepare("a");
    urls.close();
    assert.equal(await pending, null);
    assert.equal(live.size, 0);
});

test("the best copy that still exists is played", () => {
    const files = [
        makeFile({ quality: "low" }),
        makeFile({ quality: "high" }),
        makeFile({ quality: "original", isMissing: true }),
    ];
    assert.equal(findPlayableFile(files, "one")?.quality, "high");
    assert.equal(findPlayableFile(files, "other"), null);
});
