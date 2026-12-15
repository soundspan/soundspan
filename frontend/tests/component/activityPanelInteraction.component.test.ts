import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
after(() => GlobalRegistrator.unregister());

let userId = "first";
let mobile = false;
let listJobs: () => Promise<unknown>;
const video = {
    jobId: "video",
    title: "Harbor concert",
    status: "downloading",
    progressPct: 60,
};
mock.module("@/lib/auth-context", {
    exports: {
        useAuth: () => ({
            isAuthenticated: true,
            user: { id: userId, role: "admin" },
        }),
    },
});
mock.module("@/lib/api", {
    exports: {
        api: {
            listImportJobs: () => listJobs(),
            getDownloads: async () => [],
            getDownloadAvailability: async () => ({ enabled: true }),
        },
    },
});
mock.module("@/lib/logger", {
    exports: { createFrontendLogger: () => ({ error: () => undefined }) },
});
mock.module("next/navigation", { exports: { useRouter: () => ({}) } });
mock.module("@/hooks/useNotifications", {
    exports: {
        useNotifications: () => ({ unreadCount: 0 }),
        useActiveDownloads: () => ({ downloads: [] }),
    },
});
mock.module("@/hooks/useActiveYouTubeDownloads", {
    exports: {
        useActiveYouTubeDownloads: () => ({
            jobs: [video],
            activeCount: 1,
            isError: false,
        }),
    },
});
mock.module("@/hooks/useSocialPresence", {
    exports: { useSocialPresence: () => ({ users: [] }) },
});
mock.module("@/hooks/useMediaQuery", {
    exports: {
        useIsMobile: () => mobile,
        useIsTablet: () => false,
    },
});
mock.module("@/components/activity/NotificationsTab", {
    exports: { NotificationsTab: () => null },
});
mock.module("@/components/activity/HistoryTab", {
    exports: { HistoryTab: () => null },
});
mock.module("@/components/activity/SocialTab", {
    exports: { SocialTab: () => null },
});

function imports(name: string) {
    return {
        jobs: [
            {
                id: name,
                userId,
                playlistName: name,
                status: "completed",
                sourceType: "YouTube",
                createdAt: "2026-01-01T00:00:00Z",
            },
        ],
    };
}

beforeEach(() => {
    userId = "first";
    mobile = false;
    listJobs = async () => imports("Playlist " + userId);
});

async function mount(t: TestContext) {
    const { createRoot } = await import("react-dom/client");
    const { DownloadProvider } = await import("../../lib/download-context");
    const { ActivityPanel, ActivityPanelToggle } =
        await import("../../components/layout/ActivityPanel");
    const element = document.createElement("div");
    document.body.appendChild(element);
    const root = createRoot(element);
    t.after(async () => {
        await React.act(async () => root.unmount());
        element.remove();
    });
    const render = (isOpen = true) =>
        React.act(async () => {
            root.render(
                React.createElement(
                    DownloadProvider,
                    null,
                    React.createElement(ActivityPanelToggle),
                    React.createElement(ActivityPanel, {
                        isOpen,
                        onToggle: () => undefined,
                    }),
                ),
            );
        });
    await render();
    async function click(label: string) {
        const button = element.querySelector<HTMLButtonElement>(
            'button[title="' + label + '"]',
        );
        assert.ok(button);
        await React.act(async () => button.click());
    }
    return { element, render, click };
}

test("a late import response cannot fill the next admin's panel", async (t) => {
    const other = Promise.withResolvers<unknown>();
    listJobs = () => other.promise;
    const { element, render, click } = await mount(t);
    await click("Imports");
    userId = "second";
    listJobs = async () => imports("Playlist second");
    await render();
    await React.act(async () => other.resolve(imports("Playlist first")));
    assert.match(element.textContent ?? "", /Playlist second/);
    assert.doesNotMatch(element.textContent ?? "", /Playlist first/);
    await render(false);
    assert.doesNotMatch(element.textContent ?? "", /Playlist second/);
});

test("the toggle dispatches once and switching layouts preserves the selected video list", async (t) => {
    const toggle = mock.fn();
    window.addEventListener("toggle-activity-panel", toggle);
    t.after(() => window.removeEventListener("toggle-activity-panel", toggle));
    const { element, click, render } = await mount(t);
    await click("Toggle activity panel");
    assert.equal(toggle.mock.callCount(), 1);
    await click("Active");
    assert.match(element.textContent ?? "", /Harbor concert/);
    assert.match(element.textContent ?? "", /60%/);
    mobile = true;
    await render();
    assert.match(element.textContent ?? "", /Harbor concert/);
    await click("Imports");
    assert.match(element.textContent ?? "", /Playlist first/);
    assert.doesNotMatch(element.textContent ?? "", /Harbor concert/);
});
