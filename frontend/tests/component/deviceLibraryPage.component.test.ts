import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import type { Track } from "../../lib/audio-state-context";
import type { DeviceContents } from "../../lib/deviceLibrary/access";
import { DeviceLibrary } from "../../lib/deviceLibrary/library";
import {
    makeFile,
    makeProfile,
    makeTrack,
    makeTransfer,
    MemoryDeviceStorage,
    SCOPE,
} from "../fixtures/deviceLibrary";

GlobalRegistrator.register({ url: "http://localhost/on-this-device" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(() => GlobalRegistrator.unregister());

const storage = new MemoryDeviceStorage();
const library = new DeviceLibrary({
    storage,
    api: {
        prepare: async () => {
            throw new Error("No transfer runs in this suite");
        },
        fetchPart: async () => ({ bytes: new ArrayBuffer(0), sha256: null }),
    },
    fetchArtwork: async () => new Blob(),
    canFetchArtwork: async () => true,
    digest: async () => "",
    createId: () => "id",
    now: () => 1,
    wait: async () => {},
    isServerUnreachable: () => true,
    withTransferLock: (_scope, _signal, work) => work(),
    readSpace: async () => ({ usageBytes: 0, quotaBytes: 1024 ** 3 }),
    isPersistent: async () => false,
    requestPersistence: async () => false,
    reconcile: async (files) => files.map(() => "ok"),
    announceChange: () => {},
    onArtworkFailure: () => {},
    onFailure: () => {},
});

let unsupported: string | null = null;
let readiness: boolean | null = null;
let contents: DeviceContents = "empty";
const auth = {
    isAuthenticated: false,
    isOfflineLibrary: false,
    user: null as object | null,
};
const playTracks = mock.fn<(tracks: Track[], index: number) => void>();
mock.module("@/lib/deviceLibrary/runtime", {
    namedExports: {
        deviceLibrary: library,
        getUnsupportedReason: () => unsupported,
        offlineOpening: {
            subscribe: () => () => {},
            getReadiness: () => readiness,
        },
        readDeviceArtwork: async () => new Map(),
        onDroppedPlays: () => () => {},
        openDeviceLibrary: async () => {},
        deviceAccess: {
            readContents: async () => contents,
            confirm: async () => SCOPE,
        },
        playOutbox: {},
        sweepDeviceStorage: async () => {},
    },
});
mock.module("@/lib/auth-context", { namedExports: { useAuth: () => auth } });
mock.module("@/lib/audio-controls-context", {
    namedExports: { useAudioControls: () => ({ playTracks }) },
});

let root: Root;
let page: HTMLElement;

beforeEach(async () => {
    unsupported = null;
    auth.isOfflineLibrary = false;
    playTracks.mock.resetCalls();
    storage.files.clear();
    storage.transfers.clear();
    await storage.writeProfile(makeProfile());
    page = document.createElement("div");
    document.body.append(page);
});
afterEach(async () => {
    await act(async () => root.unmount());
    library.close();
    page.remove();
});

async function render(element: React.ReactNode): Promise<void> {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(page);
    await act(async () => {
        await library.open(SCOPE);
        root.render(element);
    });
}

async function renderPage(): Promise<void> {
    const { DeviceLibraryView } =
        await import("../../features/device-library/components/DeviceLibraryView");
    await render(React.createElement(DeviceLibraryView));
}

const control = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) =>
            (button.getAttribute("aria-label") ?? button.textContent) === name,
    );
const press = (name: string) =>
    act(async () => {
        control(name)!.click();
        await new Promise((resolve) => setImmediate(resolve));
    });
const text = () => page.textContent ?? "";

test("saved music plays in album order without its missing files", async () => {
    storage.seed({
        files: [
            makeFile({ trackId: "b", albumOrder: 2 }),
            makeFile({ trackId: "a", albumOrder: 1 }),
            makeFile({ trackId: "gone", albumOrder: 3, isMissing: true }),
        ],
    });
    await renderPage();
    assert.match(text(), /Missing: the browser deleted this file/);
    assert.equal(control("Play Track gone")!.disabled, true);
    await press("Play Track b");
    const [tracks, index] = playTracks.mock.calls[0].arguments;
    assert.deepEqual([tracks.map((track) => track.id), index], [["a", "b"], 1]);
});

test("a listener can remove a track and a whole album", async () => {
    storage.seed({
        files: ["a", "b", "c"].map((trackId) => makeFile({ trackId })),
    });
    await renderPage();
    await press("Remove Track a from this device");
    assert.equal(storage.files.size, 2);
    await press("Remove album Album from this device");
    await press("Remove");
    assert.equal(storage.files.size, 0);
    assert.match(text(), /No music on this device/);
});

test("a stopped save names its reason and can be cancelled", async () => {
    storage.seed({
        transfers: [
            makeTransfer({ trackId: "a", failure: "space" }),
            makeTransfer({ trackId: "b" }),
        ],
    });
    await renderPage();
    assert.match(text(), /no free space/);
    assert.equal(control("Play Track a"), undefined);
    await press("Retry Track a");
    assert.doesNotMatch(text(), /no free space/);
    await press("Cancel Track a");
    assert.deepEqual(
        [...storage.transfers.values()].map((row) => row.trackId),
        ["b"],
    );
});

test("the page explains an unsupported browser and a lost connection", async () => {
    unsupported = "insecure";
    auth.isOfflineLibrary = true;
    await renderPage();
    assert.match(text(), /HTTPS/);
    assert.match(text(), /server cannot be reached/);
});

test("an album button follows the album onto the device", async () => {
    const { SaveToDeviceButton } =
        await import("../../features/device-library/components/SaveToDeviceButton");
    await render(
        React.createElement(SaveToDeviceButton, {
            tracks: [makeTrack("a"), makeTrack("b")],
            albumOrder: new Map([["a", 1]]),
        }),
    );
    await press("Save to this device");
    assert.match(text(), /Saving 0 of 2/);
    const order = [...storage.transfers.values()].map((row) => row.albumOrder);
    assert.deepEqual(order, [1, undefined]);
});

test("a press before the device library is open still saves, once", async () => {
    const { SaveToDeviceButton } =
        await import("../../features/device-library/components/SaveToDeviceButton");
    await render(
        React.createElement(SaveToDeviceButton, {
            tracks: [makeTrack("a"), makeTrack("b")],
            albumOrder: new Map(),
        }),
    );
    await act(async () => library.close());
    const addTransfers = mock.method(storage, "addTransfers");
    await press("Save to this device");
    await press("Save to this device");
    assert.equal(addTransfers.mock.callCount(), 0);
    await act(async () => library.open(SCOPE));
    assert.match(text(), /Saving 0 of 2/);
    assert.equal(addTransfers.mock.callCount(), 1);
    addTransfers.mock.restore();
});

test("sign-out asks about saved music and accepts every answer", async () => {
    const { DeviceLibraryProvider } =
        await import("../../features/device-library/components/DeviceLibraryProvider");
    const { useConfirmSignOut } =
        await import("../../features/device-library/deviceLibraryContext");
    let confirm!: ReturnType<typeof useConfirmSignOut>;
    function View() {
        confirm = useConfirmSignOut();
        return null;
    }
    await render(
        React.createElement(
            DeviceLibraryProvider,
            null,
            React.createElement(View),
        ),
    );
    assert.equal(await confirm(), "remove");
    const suggestions = [];
    for (const [stored, button, choice] of [
        ["music", "Remove from this device", "remove"],
        ["music", "Keep for my next sign-in", "keep"],
        ["unknown", "Keep for my next sign-in", "keep"],
        ["unknown", "Close", null],
    ] as const) {
        contents = stored;
        let answer!: ReturnType<typeof confirm>;
        await act(async () => {
            answer = confirm();
        });
        const [, first] = document.querySelectorAll('[role="dialog"] button');
        suggestions.push(first.textContent);
        await press(button);
        assert.equal(await answer, choice);
    }
    // Unknown contents must never lead with a deletion.
    assert.deepEqual(suggestions, [
        "Remove from this device",
        "Remove from this device",
        "Keep for my next sign-in",
        "Keep for my next sign-in",
    ]);
});

test("a failed removal names what the listener can do", async (t) => {
    // The components load the CommonJS build, which module mocks miss.
    const { toast } = createRequire(import.meta.url)(
        "sonner",
    ) as typeof import("sonner");
    const { showSignOutResult } =
        await import("../../features/device-library/deviceActions");
    const success = t.mock.method(toast, "success", () => 1);
    const warning = t.mock.method(toast, "warning", () => 1);
    showSignOutResult(false);
    assert.equal(success.mock.callCount(), 0);
    const [, options] = warning.mock.calls[0].arguments as unknown as [
        string,
        { description: string },
    ];
    assert.match(options.description, /Clear the site data/);
    showSignOutResult(true);
    assert.equal(success.mock.callCount(), 1);
    assert.equal(warning.mock.callCount(), 1);
});

for (const [state, message] of [
    [null, /Getting ready for offline use/],
    [false, /cannot open without a connection/],
    [true, null],
] as const) {
    test(`saved music explains offline readiness ${state}`, async (t) => {
        t.after(() => (readiness = null));
        readiness = state;
        await renderPage();
        const anyMessage = /Getting ready|cannot open without/;
        // Nothing needs to be ready while nothing is saved.
        assert.doesNotMatch(text(), anyMessage);
        storage.seed({ files: [makeFile()] });
        await act(() => library.refresh());
        if (message) assert.match(text(), message);
        else assert.doesNotMatch(text(), anyMessage);
    });
}

test("a rejected renewal reaches the shared locking path", async (t) => {
    const { api } = await import("../../lib/api");
    const { DeviceLibraryProvider } =
        await import("../../features/device-library/components/DeviceLibraryProvider");
    t.after(() => Object.assign(auth, { isAuthenticated: false, user: null }));
    Object.assign(auth, { isAuthenticated: true, user: { id: "a" } });
    // Onboarding issues an access token without a refresh token.
    api.setToken("access-only");
    const answers: (() => Response)[] = [
        () => {
            throw new TypeError("Failed to fetch");
        },
        () => Response.json({ code: "AUTH_REQUIRED" }, { status: 401 }),
    ];
    t.mock.method(globalThis, "fetch", async () => answers.shift()!());
    const expired = mock.fn();
    window.addEventListener("auth:session-expired", expired);
    t.after(() => window.removeEventListener("auth:session-expired", expired));
    await render(React.createElement(DeviceLibraryProvider, null));
    await act(async () => window.dispatchEvent(new Event("online")));
    assert.equal(expired.mock.callCount(), 0);
    await act(async () => window.dispatchEvent(new Event("online")));
    assert.equal(expired.mock.callCount(), 1);
    assert.equal(api.getToken(), null);
});

test("removing an album also stops its other tracks", async () => {
    const other = makeTrack("elsewhere", {
        album: { id: "other-album", title: "Other" },
    });
    storage.seed({
        files: [makeFile()],
        transfers: [
            makeTransfer({ trackId: "two" }),
            makeTransfer({ trackId: "elsewhere", track: other }),
        ],
    });
    await renderPage();
    await press("Remove album Album from this device");
    await press("Remove");
    assert.deepEqual(library.getState().files, []);
    assert.deepEqual(
        library.getState().transfers.map((row) => row.trackId),
        ["elsewhere"],
    );
});
