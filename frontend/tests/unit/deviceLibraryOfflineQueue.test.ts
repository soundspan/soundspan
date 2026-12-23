import assert from "node:assert/strict";
import test from "node:test";
import { findNextAvailableIndex } from "../../lib/deviceLibrary/offlineQueue";
import {
    isServerUnreachable,
    setOfflineLibrary,
} from "../../lib/deviceLibrary/connection";

const queue = Array.from({ length: 4 }, () => ({}));
const base = {
    queue,
    currentIndex: 1,
    isShuffle: false,
    shuffleIndices: [],
    repeatMode: "off" as const,
};
const only = (saved: number) => (index: number) => index === saved;

test("the search follows queue, shuffle and repeat order", () => {
    assert.equal(findNextAvailableIndex(base, only(3)), 3);
    assert.equal(findNextAvailableIndex(base, only(0)), null);
    const repeating = { ...base, repeatMode: "all" as const };
    assert.equal(findNextAvailableIndex(repeating, only(0)), 0);
    const shuffled = {
        ...base,
        isShuffle: true,
        shuffleIndices: [3, 1, 2, 0],
    };
    assert.equal(findNextAvailableIndex(shuffled, only(0)), 0);
    assert.equal(findNextAvailableIndex(shuffled, only(3)), null);
});

test("a repeating queue without saved music ends the search", () => {
    let visits = 0;
    const index = findNextAvailableIndex({ ...base, repeatMode: "all" }, () => {
        visits += 1;
        return false;
    });
    assert.equal(index, null);
    assert.equal(visits, queue.length - 1);
});

test("a server on this computer stays reachable without a network", (t) => {
    t.mock.getter(globalThis, "navigator", () => ({ onLine: false }));
    const at = (hostname: string) => {
        Object.assign(globalThis, { window: { location: { hostname } } });
        return isServerUnreachable();
    };
    t.after(() => {
        Reflect.deleteProperty(globalThis, "window");
        setOfflineLibrary(false);
    });
    assert.equal(at("music.example"), true);
    assert.equal(at("localhost"), false);
    assert.equal(at("127.0.0.1"), false);
    setOfflineLibrary(true);
    assert.equal(at("localhost"), true);
});
