import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
after(() => GlobalRegistrator.unregister());
let user: string | null = "A";
let library: () => Promise<ReturnType<typeof rows>>;
let videoFailed = false;
let stop: (id: string) => Promise<unknown>;
let requested: string[] = [];
let mobile = false;

function rows(owner: string, count = 1) {
    return Array.from({ length: count }, (_, i) => ({
        id: owner + i,
        subject: owner + " job " + i,
        type: "album",
        createdAt: new Date().toISOString(),
        status: "pending",
        cancelAction: "cancel",
    }));
}
mock.module("@/lib/auth-context", {
    exports: {
        useAuth: () => ({
            isAuthenticated: !!user,
            user: user ? { id: user, role: "admin" } : null,
        }),
    },
});
mock.module("@/lib/api", {
    exports: {
        api: {
            captureSession: () => {
                const account = user;
                return () => account === user;
            },
            getDownloadAvailability: async () => ({ enabled: true }),
            getDownloads: () => library(),
            deleteDownload: (id: string) => {
                requested.push(id);
                return stop(id);
            },
        },
    },
});
mock.module("@/lib/logger", {
    exports: { createFrontendLogger: () => ({ error: () => undefined }) },
});
mock.module("@/hooks/useNotifications", {
    exports: {
        useNotifications: () => ({ unreadCount: 0 }),
        useActiveDownloads: () => ({ downloads: [] }),
    },
});
mock.module("@/hooks/useActiveYouTubeDownloads", {
    exports: {
        useActiveYouTubeDownloads: () => ({
            jobs: [],
            activeCount: 0,
            refetch: async () => ({ isError: videoFailed }),
            isError: videoFailed,
        }),
    },
});
mock.module("@/hooks/useSocialPresence", {
    exports: { useSocialPresence: () => ({ users: [] }) },
});
mock.module("@/hooks/useMediaQuery", {
    exports: { useIsMobile: () => mobile, useIsTablet: () => false },
});
mock.module("@/components/activity/NotificationsTab", {
    exports: { NotificationsTab: () => null },
});
mock.module("@/components/activity/ImportsTab", {
    exports: { ImportsTab: () => null },
});
mock.module("@/components/activity/SocialTab", {
    exports: { SocialTab: () => null },
});
mock.module("@/components/activity/HistoryTab", {
    exports: { HistoryTab: () => null },
});

beforeEach(() => {
    user = "A";
    mobile = false;
    videoFailed = false;
    requested = [];
    library = async () => rows("A");
    stop = async () => ({ success: true, status: "cancelled" });
});

async function mount(t: TestContext) {
    const { DownloadProvider } = await import("../../lib/download-context");
    const { ActivityPanel } =
        await import("../../components/layout/ActivityPanel");
    const { createRoot } = await import("react-dom/client");
    const element = document.createElement("div");
    document.body.appendChild(element);
    const root = createRoot(element);
    t.after(async () => {
        await React.act(async () => root.unmount());
        element.remove();
    });
    async function render(
        activeTab: "active" | "history" = "active",
        isOpen = true,
    ) {
        await React.act(async () =>
            root.render(
                React.createElement(
                    DownloadProvider,
                    null,
                    React.createElement(ActivityPanel, {
                        isOpen,
                        activeTab,
                        onToggle: () => undefined,
                    }),
                ),
            ),
        );
    }
    await render();
    const all = () =>
        Array.from(element.querySelectorAll("button")).find((item) =>
            item.textContent?.startsWith("Cancel all"),
        );
    return { element, render, all };
}

test("a new admin cannot see or stop jobs from the previous poll or a late response", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { element, render, all } = await mount(t);
    assert.match(element.textContent ?? "", /A job/);
    const late = Promise.withResolvers<ReturnType<typeof rows>>();
    const previousPoll = mock.fn(() => late.promise);
    library = previousPoll;
    await React.act(async () => {
        window.dispatchEvent(new CustomEvent("download-status-changed"));
        t.mock.timers.tick(0);
    });
    assert.equal(previousPoll.mock.callCount(), 1);
    user = null;
    await render();
    user = "B";
    const next = Promise.withResolvers<ReturnType<typeof rows>>();
    library = () => next.promise;
    await render();
    await React.act(async () => late.resolve(rows("LATE")));
    assert.doesNotMatch(element.textContent ?? "", /A job|LATE job/);
    assert.equal(all(), undefined);
    await React.act(async () => next.resolve(rows("B")));
    assert.match(element.textContent ?? "", /B job/);
    assert.deepEqual(requested, []);
});

test("the batch limit and outcomes survive leaving and reopening the active tab", async (t) => {
    const hold = Promise.withResolvers<void>();
    library = async () => rows("A", 7);
    stop = async (id) => {
        await hold.promise;
        return { success: id !== "A2", status: "cancelled" };
    };
    const { element, render, all } = await mount(t);
    await React.act(async () => all()?.click());
    await render("history");
    mobile = true;
    await render("active");
    await React.act(async () => all()?.click());
    assert.equal(requested.length, 3);
    await React.act(async () => hold.resolve());
    await render("history");
    await render();
    assert.equal(requested.length, 7);
    assert.match(
        element.querySelector('[role="alert"]')?.textContent ?? "",
        /A job 2/,
    );
});

test("a failed library refresh after a stop warns and a successful poll clears the warning", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { element, all } = await mount(t);
    const failedPoll = mock.fn(async () => {
        throw new Error("private details");
    });
    library = failedPoll;
    await React.act(async () => all()?.click());
    await React.act(async () => t.mock.timers.tick(0));
    assert.equal(failedPoll.mock.callCount(), 1);
    assert.match(element.textContent ?? "", /could not refresh/i);
    assert.doesNotMatch(element.textContent ?? "", /private details/);
    const freshPoll = mock.fn(async () => []);
    library = freshPoll;
    await React.act(async () => {
        window.dispatchEvent(new CustomEvent("download-status-changed"));
        t.mock.timers.tick(0);
    });
    assert.equal(freshPoll.mock.callCount(), 1);
    assert.doesNotMatch(element.textContent ?? "", /could not refresh/i);
});

test("a failed YouTube poll warns while library actions stay available", async (t) => {
    videoFailed = true;
    const { element, all } = await mount(t);
    assert.match(element.textContent ?? "", /could not refresh/i);
    assert.ok(all());
});

test("the closed desktop panel makes stop buttons inert", async (t) => {
    const { element, render, all } = await mount(t);
    const toggle = () =>
        element.querySelector<HTMLButtonElement>(
            'button[title="Open activity panel"]',
        );
    assert.equal(toggle()?.disabled, true);
    await render("active", false);
    assert.ok(all()?.closest("[inert]"));
    assert.equal(toggle()?.disabled, false);
});

test("the mobile backdrop is a named close control", async (t) => {
    mobile = true;
    const { element } = await mount(t);
    assert.ok(
        element.querySelector('button[aria-label="Close activity panel"]'),
    );
});
