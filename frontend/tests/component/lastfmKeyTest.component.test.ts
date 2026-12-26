import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React from "react";

GlobalRegistrator.register({ url: "http://localhost/admin" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const user = { id: "admin", role: "admin" };
let reply: object;
mock.module("@/lib/auth-context", {
    exports: { useAuth: () => ({ isAuthenticated: true, user }) },
});
mock.module("@/lib/logger", {
    exports: { createFrontendLogger: () => ({ error: () => {} }) },
});
mock.module("@/hooks/useTidalStatus", {
    exports: { useRefreshTidalStatus: () => () => {} },
});
mock.module("@/hooks/useProviderStatus", {
    exports: {
        useForgetCatalogResults: () => () => {},
        useRefreshProviderStatus: () => () => {},
    },
});
mock.module("@/lib/api", {
    exports: {
        api: {
            getSystemSettings: async () => ({ lastfmApiKey: "key" }),
            getSettings: async () => ({ maxCacheSizeMb: 1 }),
            testLastfm: async () => reply,
        },
    },
});

for (const [name, answer, shown] of [
    ["without Pro", { success: true, needsPro: true }, /data needs Pro$/],
    ["with Pro", { success: true }, /^Connected$/],
] as const) {
    test(`the key test shows a key ${name}`, async (t) => {
        reply = answer;
        const { createRoot } = await import("react-dom/client");
        const { useSystemSettings } =
            await import("../../features/settings/hooks/useSystemSettings");
        const { AIServicesSection } =
            await import("../../features/settings/components/sections/AIServicesSection");
        function Page() {
            const { systemSettings, testService } = useSystemSettings();
            if (!systemSettings) return null;
            return React.createElement(AIServicesSection, {
                settings: systemSettings,
                onUpdate: () => {},
                onTest: testService,
                isTesting: false,
            });
        }
        const host = document.body.appendChild(document.createElement("div"));
        const root = createRoot(host);
        t.after(async () => {
            await React.act(async () => root.unmount());
            host.remove();
        });
        await React.act(async () => root.render(React.createElement(Page)));
        const button = [...host.querySelectorAll("button")].find(
            ({ textContent }) => textContent === "Test Connection",
        );
        await React.act(async () => button?.click());
        const messages = [...host.querySelectorAll("span, p")].map(
            ({ textContent }) => textContent?.trim() ?? "",
        );
        assert.ok(messages.some((message) => shown.test(message)));
    });
}
