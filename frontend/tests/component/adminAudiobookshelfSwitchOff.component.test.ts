import assert from "node:assert/strict";
import { after, mock, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React from "react";
import type { SystemSettings } from "../../features/settings/types";

GlobalRegistrator.register({ url: "http://localhost/admin" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const user = { id: "admin", role: "admin" };
const sent: object[] = [];
mock.module("next/navigation", {
    exports: { useRouter: () => ({ replace: () => {} }) },
});
/** Each section becomes one switch for Audiobookshelf. */
function Switch({
    settings,
    onUpdate,
}: {
    settings?: SystemSettings;
    onUpdate?: (updates: Partial<SystemSettings>) => void;
}) {
    if (!settings || !onUpdate) return null;
    const checked = settings.audiobookshelfEnabled;
    return React.createElement(
        "button",
        {
            role: "switch",
            "aria-checked": checked,
            onClick: () => onUpdate({ audiobookshelfEnabled: !checked }),
        },
        "Audiobookshelf",
    );
}
mock.module("next/dynamic", { exports: { default: () => Switch } });
mock.module("@/lib/auth-context", {
    exports: {
        useAuth: () => ({ isAuthenticated: true, isLoading: false, user }),
    },
});
mock.module("@/lib/features-context", {
    exports: { useFeatures: () => ({ federation: false }) },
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
mock.module("@/features/settings/components/ui", {
    exports: {
        SettingsLayout: ({ children }: { children: React.ReactNode }) =>
            children,
    },
});
mock.module("@/lib/api", {
    exports: {
        api: {
            getSystemSettings: async () => ({ audiobookshelfEnabled: true }),
            getSettings: async () => ({ maxCacheSizeMb: 1 }),
            updateSystemSettings: async (settings: object) => {
                sent.push(settings);
            },
        },
    },
});

async function openPage(t: TestContext) {
    sent.length = 0;
    const { createRoot } = await import("react-dom/client");
    const { default: AdminPage } = await import("../../app/admin/page");
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    t.after(async () => {
        await React.act(async () => root.unmount());
        host.remove();
    });
    await React.act(async () => root.render(React.createElement(AdminPage)));
    return (name: string) =>
        React.act(async () => {
            const button = [...host.querySelectorAll("button")].find(
                ({ textContent }) => textContent === name,
            );
            assert.ok(button, `no button ${name}`);
            button.click();
        });
}

const dialog = () => document.querySelector('[role="dialog"]');
const isOn = () =>
    document.querySelector('[role="switch"]')?.getAttribute("aria-checked");

test("turning Audiobookshelf off names the lost progress and waits for the admin", async (t) => {
    const click = await openPage(t);
    await click("Audiobookshelf");
    await click("Save");
    assert.match(
        dialog()?.textContent ?? "",
        /deletes the audiobook progress of every user in the audiobooks of this server/,
    );
    assert.deepEqual(sent, []);

    await click("Cancel");
    assert.equal(dialog(), null);
    assert.deepEqual(sent, []);
    assert.equal(isOn(), "false");

    await click("Save");
    await click("Turn off and delete");
    assert.equal(dialog(), null);
    assert.deepEqual(sent, [{ audiobookshelfEnabled: false }]);
});

test("a save that leaves Audiobookshelf on does not ask", async (t) => {
    const click = await openPage(t);
    await click("Audiobookshelf");
    await click("Audiobookshelf");
    await click("Save");
    assert.equal(dialog(), null);
    assert.deepEqual(sent, [{}]);
});
