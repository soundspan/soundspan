import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";

GlobalRegistrator.register({ url: "http://localhost/on-this-device" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(() => GlobalRegistrator.unregister());

const setTrackPreference = mock.fn(async () => ({
    trackId: "a",
    signal: "thumbs_up",
}));
mock.module("@/lib/api", {
    exports: {
        api: {
            getTrackPreference: async () => ({ trackId: "a", signal: "clear" }),
            setTrackPreference,
            captureSession: () => () => true,
        },
    },
});

test("a like never waits for a connection and is disabled without a server", async (t) => {
    const { createRoot } = await import("react-dom/client");
    const { makeQueryClient } = await import("../../lib/query-client");
    const { TrackPreferenceButtons } =
        await import("../../components/player/TrackPreferenceButtons");
    const { setOfflineLibrary } =
        await import("../../lib/deviceLibrary/connection");
    const client = makeQueryClient();
    const page = document.createElement("div");
    const root = createRoot(page);
    t.after(async () => {
        await act(async () => root.unmount());
        client.clear();
        onlineManager.setOnline(true);
        setOfflineLibrary(false);
    });
    await act(async () =>
        root.render(
            React.createElement(
                QueryClientProvider,
                { client },
                React.createElement(TrackPreferenceButtons, { trackId: "a" }),
            ),
        ),
    );
    const like = page.querySelector("button")!;
    onlineManager.setOnline(false);
    await act(async () => like.click());
    assert.equal(setTrackPreference.mock.callCount(), 1);
    assert.equal(client.getMutationCache().getAll()[0].state.isPaused, false);
    await act(async () => onlineManager.setOnline(true));
    assert.equal(setTrackPreference.mock.callCount(), 1);

    await act(async () => setOfflineLibrary(true));
    assert.equal(like.disabled, true);
});
