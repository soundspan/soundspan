import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createPlaybackStorageKeys } from "../../lib/playback-storage";
import {
    readPersistedTrackPosition,
    resetPersistedTrackStartPosition,
} from "../../lib/persisted-playback-position";

type StorageLike = {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
    removeItem: (key: string) => void;
};

type GlobalScope = typeof globalThis & {
    window?: unknown;
    localStorage?: unknown;
};

const keys = createPlaybackStorageKeys("listener");
const globalScope = globalThis as GlobalScope;

let previousWindow: unknown;
let previousLocalStorage: unknown;

function installStorage(options?: { throwOnSet?: boolean }) {
    const values = new Map<string, string>();
    const storage: StorageLike = {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
            if (options?.throwOnSet) {
                throw new Error("write blocked");
            }
            values.set(key, value);
        },
        removeItem: (key) => {
            values.delete(key);
        },
    };

    (globalScope as any).window = {
        localStorage: storage,
    };
    (globalScope as any).localStorage = storage;

    return values;
}

beforeEach(() => {
    previousWindow = globalScope.window;
    previousLocalStorage = globalScope.localStorage;
});

afterEach(() => {
    if (typeof previousWindow === "undefined") {
        Reflect.deleteProperty(globalScope, "window");
    } else {
        (globalScope as any).window = previousWindow;
    }

    if (typeof previousLocalStorage === "undefined") {
        Reflect.deleteProperty(globalScope, "localStorage");
    } else {
        (globalScope as any).localStorage = previousLocalStorage;
    }
});

test("no-ops when track id is missing", () => {
    const values = installStorage();

    resetPersistedTrackStartPosition(keys, "");

    assert.equal(values.size, 0);
});

test("writes reset playback position and track id keys", () => {
    const values = installStorage();

    resetPersistedTrackStartPosition(keys, "track-42");

    assert.ok(keys.CURRENT_TIME && keys.CURRENT_TIME_TRACK_ID);
    assert.equal(values.get(keys.CURRENT_TIME.current), "0");
    assert.equal(values.get(keys.CURRENT_TIME_TRACK_ID.current), "track-42");
    assert.equal(values.has("soundspan_current_time"), false);
    assert.equal(values.has("soundspan_current_time_track_id"), false);
});

test("resumes only a matching track for the same account", () => {
    const values = installStorage();
    assert.ok(keys.CURRENT_TIME && keys.CURRENT_TIME_TRACK_ID);
    values.set(keys.CURRENT_TIME.current, "42.25");
    values.set(keys.CURRENT_TIME_TRACK_ID.current, "track");
    assert.equal(readPersistedTrackPosition(keys, "track"), 42.25);
    assert.equal(readPersistedTrackPosition(keys, "changed"), 0);
    assert.equal(
        readPersistedTrackPosition(createPlaybackStorageKeys("other"), "track"),
        0,
    );
    assert.equal(
        readPersistedTrackPosition(createPlaybackStorageKeys(null), "track"),
        0,
    );
    for (const invalid of ["42extra", "-5", "Infinity", "NaN"]) {
        values.set(keys.CURRENT_TIME.current, invalid);
        assert.equal(readPersistedTrackPosition(keys, "track"), 0);
    }
});

test("ignores storage write failures", () => {
    installStorage({ throwOnSet: true });

    assert.doesNotThrow(() => {
        resetPersistedTrackStartPosition(keys, "track-99");
    });
});

test("no-ops when window is unavailable", () => {
    Reflect.deleteProperty(globalScope, "window");
    Reflect.deleteProperty(globalScope, "localStorage");

    assert.doesNotThrow(() => {
        resetPersistedTrackStartPosition(keys, "track-11");
    });
});
