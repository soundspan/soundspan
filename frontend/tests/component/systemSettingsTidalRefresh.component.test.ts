import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React from "react";
import type { SystemSettings } from "../../features/settings/types";

GlobalRegistrator.register({ url: "http://localhost/admin" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const user = { id: "admin", role: "admin" };
const refresh = mock.fn();
const sent: object[] = [];
let saveCache: () => Promise<unknown> = async () => ({});
const saved = {
    tidalEnabled: true,
    tidalStreamingUseInstanceAccount: false,
    showVersion: false,
};
mock.module("@/lib/auth-context", {
    exports: { useAuth: () => ({ isAuthenticated: true, user }) },
});
mock.module("@/lib/logger", {
    exports: { createFrontendLogger: () => ({ error: () => {} }) },
});
mock.module("@/hooks/useTidalStatus", {
    exports: { useRefreshTidalStatus: () => refresh },
});
mock.module("@/lib/api", {
    exports: {
        api: {
            getSystemSettings: async () => saved,
            getSettings: async () => ({ maxCacheSizeMb: 1 }),
            updateSystemSettings: async (settings: object) => {
                sent.push(settings);
            },
            updateSettings: () => saveCache(),
        },
    },
});

test("saving the sharing mode refreshes this browser's TIDAL status", async (t) => {
    const { createRoot } = await import("react-dom/client");
    const { useSystemSettings } =
        await import("../../features/settings/hooks/useSystemSettings");
    let form: ReturnType<typeof useSystemSettings> | undefined;
    function Form() {
        const current = useSystemSettings();
        React.useEffect(() => {
            form = current;
        });
        return null;
    }
    const root = createRoot(document.createElement("div"));
    t.after(() => React.act(async () => root.unmount()));
    await React.act(async () => root.render(React.createElement(Form)));
    const save = (changes: Partial<SystemSettings>) =>
        React.act(async () => {
            assert.ok(form?.systemSettings);
            await form.saveSystemSettings({
                ...form.systemSettings,
                ...changes,
            });
        });
    await save({ showVersion: true });
    assert.equal(refresh.mock.callCount(), 0);
    // An older form must not undo another admin's change of the mode.
    assert.equal("tidalStreamingUseInstanceAccount" in sent[0], false);
    await save({ tidalStreamingUseInstanceAccount: true });
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(
        Reflect.get(sent[1], "tidalStreamingUseInstanceAccount"),
        true,
    );
    saveCache = async () => {
        throw new Error("offline");
    };
    await React.act(async () => {
        assert.ok(form?.systemSettings);
        await assert.rejects(
            form.saveSystemSettings({
                ...form.systemSettings,
                tidalStreamingUseInstanceAccount: false,
            }),
        );
    });
    // The server already changed the mode, although the cache size failed.
    assert.equal(refresh.mock.callCount(), 2);
    // Sharing is off on the server, so turning it on again must be sent.
    saveCache = async () => ({});
    await save({ tidalStreamingUseInstanceAccount: true });
    assert.equal(
        Reflect.get(sent[3], "tidalStreamingUseInstanceAccount"),
        true,
    );
});
