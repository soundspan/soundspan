import assert from "node:assert/strict";
import test from "node:test";
import {
    DeviceFileUrls,
    findPlayableFile,
} from "../../lib/deviceLibrary/fileUrls";
import type { SavedFile } from "../../lib/deviceLibrary/types";
import { makeFile } from "../fixtures/deviceLibrary";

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
