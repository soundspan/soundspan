import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { DownloadHistoryItem } from "../../hooks/useNotifications";

GlobalRegistrator.register();
(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
after(() => GlobalRegistrator.unregister());

const calls: string[] = [];
let session = 0;
let stop: (id: string) => Promise<unknown>;
let bulk: (id: string) => Promise<unknown>;
let dismiss: (id: string) => Promise<unknown>;
let refresh: () => Promise<unknown>;
const api = {
    captureSession: () => {
        const start = session;
        return () => session === start;
    },
    deleteDownload: (id: string) => {
        calls.push("stop " + id);
        return stop(id);
    },
    cancelYouTubeDownload: (id: string) => {
        calls.push("bulk " + id);
        return bulk(id);
    },
    clearDownloadFromHistory: (id: string) => {
        calls.push("dismiss " + id);
        return dismiss(id);
    },
};
mock.module("@/lib/api", { exports: { api } });
mock.module("@/lib/logger", {
    exports: {
        createFrontendLogger: () => ({ error: () => undefined }),
        frontendLogger: { error: () => undefined },
    },
});
mock.module("@/hooks/useNotifications", {
    exports: { useActiveDownloads: () => ({}) },
});
mock.module("@/hooks/useMediaQuery", {
    exports: { useIsMobile: () => false, useIsTablet: () => false },
});
let useBatch: typeof import("../../hooks/useDownloadActions").useDownloadBatch;
mock.module("@/lib/download-context", {
    exports: {
        useDownloadContext: () => ({
            downloadBatch: useBatch("admin"),
            downloadStatus: {
                hasActiveDownloads: true,
                activeDownloads: [
                    row("running", {
                        status: "processing",
                        cancelAction: "lidarr",
                    }),
                    row("searching", {
                        cancelAction: "unavailable",
                        startedAt: new Date().toISOString(),
                    }),
                    row("queued", { cancelAction: "unavailable" }),
                ],
                recentDownloads: [
                    row("completed", { status: "completed" }),
                    row("failed", { status: "failed" }),
                ],
                failedDownloads: [row("failed", { status: "failed" })],
            },
        }),
    },
});

beforeEach(async () => {
    useBatch = (await import("../../hooks/useDownloadActions"))
        .useDownloadBatch;
    calls.length = 0;
    stop = async () => ({ success: true, status: "cancelled", deleted: false });
    bulk = async (jobId) => ({ jobId, status: "cancelled" });
    dismiss = async () => ({ success: true });
    refresh = async () => {
        calls.push("refresh");
    };
});

function row(
    id: string,
    overrides: Partial<DownloadHistoryItem> = {},
): DownloadHistoryItem {
    const timestamp = new Date().toISOString();
    return {
        id,
        subject: "Album " + id,
        type: "album",
        createdAt: timestamp,
        updatedAt: timestamp,
        status: "pending",
        cancelAction: "cancel",
        ...overrides,
    };
}

async function createHarness(t: TestContext) {
    const { createRoot } = await import("react-dom/client");
    const element = document.createElement("div");
    document.body.appendChild(element);
    const root = createRoot(element);
    t.after(async () => {
        await React.act(async () => root.unmount());
        element.remove();
    });
    return { element, root };
}

async function mount(t: TestContext, downloads: DownloadHistoryItem[]) {
    const { ActiveDownloadsTab } =
        await import("../../components/activity/ActiveDownloadsTab");
    const { element, root } = await createHarness(t);
    const render = async (items: DownloadHistoryItem[]) =>
        React.act(async () => {
            root.render(
                React.createElement(ActiveDownloadsTab, {
                    downloads: items,
                    refetch: refresh,
                }),
            );
        });
    await render(downloads);
    return { element, render };
}

function button(element: HTMLElement, name: string) {
    const match = Array.from(element.querySelectorAll("button")).find((b) =>
        (b.getAttribute("aria-label") ?? b.textContent ?? "").startsWith(name),
    );
    assert.ok(match, "missing action " + name);
    return match;
}

async function click(element: HTMLElement, name: string) {
    await React.act(async () => button(element, name).click());
}

function conflict(code: string) {
    return Object.assign(new Error("private"), { status: 409, data: { code } });
}

function album(cancelAction: DownloadHistoryItem["cancelAction"] = "cancel") {
    return row("music", {
        status: "processing",
        cancelAction,
        metadata: { currentSource: "youtube" },
    });
}

test("a running library album can be dismissed independently of cancellation", async (t) => {
    const { element } = await mount(t, [album()]);
    assert.ok(button(element, "Cancel Album music"));
    assert.match(
        element.textContent ?? "",
        /dismiss.*keeps the transfer running/i,
    );
    await click(element, "Dismiss Album music");
    assert.deepEqual(calls, ["dismiss music", "refresh"]);
    assert.doesNotMatch(element.textContent ?? "", /Album music/);
});

test("accepted album cancellation prevents single and batch repeats while stale", async (t) => {
    stop = async (id) => ({
        success: true,
        deleted: false,
        status: id === "music" ? "pending" : "cancelled",
    });
    const { element, render } = await mount(t, [album(), row("queue")]);
    await click(element, "Cancel Album music");
    assert.match(element.textContent ?? "", /Cancellation pending/);
    assert.ok(!element.querySelector('[role="alert"]'));
    assert.ok(!element.querySelector('[aria-label="Cancel Album music"]'));
    await render([album(), row("queue")]);
    await click(element, "Cancel all (1)");
    assert.deepEqual(calls, ["stop music", "refresh", "stop queue", "refresh"]);
    assert.match(element.textContent ?? "", /Cancellation pending/);
    assert.doesNotMatch(
        element.textContent ?? "",
        /keeps the transfer running/i,
    );
});

test("a pending or finished album survives reload without another stop offer", async (t) => {
    const { element, render } = await mount(t, [album("pending")]);
    assert.match(element.textContent ?? "", /Cancellation pending/);
    assert.doesNotMatch(
        element.textContent ?? "",
        /Cancel all|keeps the transfer running/,
    );
    await render([album("finished")]);
    assert.match(element.textContent ?? "", /provider.*finished/i);
    assert.doesNotMatch(
        element.textContent ?? "",
        /Cancellation pending|Cancel all|keeps the transfer running/,
    );
    assert.deepEqual(calls, []);
});

test("a failed stop offers a named manual retry and suppresses stale failures after acceptance", async (t) => {
    stop = async () => {
        throw Object.assign(new Error("private"), {
            status: 503,
            data: { code: "retry" },
        });
    };
    const { element, render } = await mount(t, [album()]);
    await click(element, "Cancel Album music");
    assert.match(
        element.querySelector('[role="alert"]')?.textContent ?? "",
        /Album music/,
    );
    assert.ok(button(element, "Retry cancellation for Album music"));
    assert.doesNotMatch(element.textContent ?? "", /private|pending/i);
    await render([album("retry")]);
    stop = async () => ({ success: true, deleted: false, status: "pending" });
    await click(element, "Retry cancellation for Album music");
    assert.ok(!element.querySelector('[role="alert"]'));
    assert.match(element.textContent ?? "", /Cancellation pending/);
    assert.doesNotMatch(
        element.textContent ?? "",
        /Retry cancellation|Cancel all/,
    );
    assert.deepEqual(calls, ["stop music", "refresh", "stop music", "refresh"]);
    await render([album("retry")]);
    assert.ok(button(element, "Retry cancellation for Album music"));
    assert.doesNotMatch(element.textContent ?? "", /Cancellation pending/);
});

test("a failed stop is actionable on reload without automatically retrying", async (t) => {
    const { element } = await mount(t, [album("retry")]);
    assert.match(
        element.querySelector('[role="alert"]')?.textContent ?? "",
        /Album music/,
    );
    assert.deepEqual(calls, []);
    await click(element, "Retry cancellation for Album music");
    assert.deepEqual(calls, ["stop music", "refresh"]);
    assert.doesNotMatch(element.textContent ?? "", /Retry cancellation/);
});

test("a stale conflict expires when the next poll permits a stop", async (t) => {
    stop = async () => {
        throw conflict("unavailable");
    };
    const { element, render } = await mount(t, [album()]);
    await click(element, "Cancel all");
    assert.doesNotMatch(element.textContent ?? "", /Cancel all/);
    await render([album()]);
    assert.ok(button(element, "Cancel Album music"));
});

test("unconfirmed or contradictory pending responses remain failures", async (t) => {
    stop = async (id) => ({
        success: id !== "failed",
        status: "pending",
        deleted: id === "deleted",
    });
    const { element } = await mount(t, [row("failed"), row("deleted")]);
    await click(element, "Cancel all");
    const feedback = element.querySelector('[role="alert"]')?.textContent ?? "";
    assert.match(feedback, /Album failed/);
    assert.match(feedback, /Album deleted/);
    assert.doesNotMatch(element.textContent ?? "", /Cancellation pending/);
});

test("a refreshed provider result keeps its library row visible until reconciliation", async (t) => {
    stop = async () => {
        throw conflict("finished");
    };
    const { element, render } = await mount(t, [album()]);
    await click(element, "Cancel all");
    await render([album("finished")]);
    assert.match(element.textContent ?? "", /provider.*finished/i);
    assert.doesNotMatch(
        element.textContent ?? "",
        /already finished|no active downloads/i,
    );
    await click(element, "Dismiss Album music");
    assert.deepEqual(calls, [
        "stop music",
        "refresh",
        "dismiss music",
        "refresh",
    ]);
});

test("a failed dismissal preserves the stop and keeps stale stop buttons hidden", async (t) => {
    stop = async (id) => {
        if (id === "protected") throw conflict("shared");
        return { success: true, deleted: false, status: "pending" };
    };
    dismiss = async () => {
        throw new Error("unavailable");
    };
    const { element } = await mount(t, [
        album(),
        row("protected", { status: "processing" }),
    ]);
    await click(element, "Cancel all");
    await click(element, "Dismiss Album music");
    await click(element, "Dismiss Album protected");
    assert.match(element.textContent ?? "", /Cancellation pending/);
    assert.match(element.textContent ?? "", /approved request/);
    assert.doesNotMatch(element.textContent ?? "", /Cancel all/);
    assert.match(
        element.querySelector('[role="alert"]')?.textContent ?? "",
        /dismiss.*Album music.*Album protected/i,
    );
    assert.equal(calls.filter((c) => c.startsWith("stop ")).length, 2);
});

test("a stop response outranks a poll that finished before the request", async (t) => {
    const reply = Promise.withResolvers<unknown>();
    stop = () => reply.promise;
    refresh = async () => {
        throw new Error("offline");
    };
    const { element, render } = await mount(t, [album("retry")]);
    await click(element, "Retry cancellation for Album music");
    await render([album("retry")]);
    await React.act(async () =>
        reply.resolve({ success: true, deleted: false, status: "pending" }),
    );
    assert.match(element.textContent ?? "", /Cancellation pending/);
    assert.doesNotMatch(
        element.textContent ?? "",
        /Cancel all|Retry cancellation/,
    );
    assert.match(
        element.querySelector('[role="alert"]')?.textContent ?? "",
        /refresh/i,
    );
    await render([album("retry")]);
    assert.ok(button(element, "Retry cancellation for Album music"));
});

test("a later poll supersedes an unconfirmed stop after a network error", async (t) => {
    stop = async () => {
        throw new Error("offline");
    };
    const { element, render } = await mount(t, [album()]);
    await click(element, "Cancel all");
    assert.ok(element.querySelector('[role="alert"]'));
    await render([album("pending")]);
    assert.match(element.textContent ?? "", /Cancellation pending/);
    assert.ok(!element.querySelector('[role="alert"]'), "superseded failure");
});

test("completion wins a library stop race without a stale retry prompt", async (t) => {
    stop = async () => {
        throw conflict("finished");
    };
    const { element, render } = await mount(t, [row("done")]);
    await click(element, "Cancel Album done");
    await render([]);
    assert.match(element.textContent ?? "", /Album done already finished/i);
    assert.doesNotMatch(element.textContent ?? "", /retry|private/i);
    assert.ok(!element.querySelector('[role="alert"]'));
});

test("changed server capabilities replace stale stop buttons after a conflict", async (t) => {
    stop = async (id) => {
        throw conflict(id);
    };
    const { element } = await mount(
        t,
        ["lidarr", "unavailable", "shared"].map((id) => row(id)),
    );
    await click(element, "Cancel all");
    assert.doesNotMatch(element.textContent ?? "", /retry|private/i);
    assert.match(element.textContent ?? "", /Manage in Lidarr/);
    assert.match(element.textContent ?? "", /approved request/i);
    assert.ok(!element.querySelector("button"));
});

test("stale failures do not suggest retry after the last item leaves the queue", async (t) => {
    stop = async () => {
        throw new Error("timeout");
    };
    const { element, render } = await mount(t, [row("unknown")]);
    await click(element, "Cancel all");
    await render([]);
    assert.doesNotMatch(element.textContent ?? "", /retry/i);
});

async function mountNotifications(t: TestContext) {
    const { DownloadNotifications } =
        await import("../../components/DownloadNotifications");
    const { element, root } = await createHarness(t);
    await React.act(async () =>
        root.render(React.createElement(DownloadNotifications)),
    );
    return element;
}

test("the notification popup only dismisses each visible terminal job once", async (t) => {
    const element = await mountNotifications(t);
    await click(element, "Clear completed");
    assert.deepEqual([...calls].sort(), [
        "dismiss completed",
        "dismiss failed",
    ]);
    assert.match(element.textContent ?? "", /Album running/);
    assert.doesNotMatch(element.textContent ?? "", /Album completed/);
});

test("notification dismissal keeps an unconfirmed job visible", async (t) => {
    dismiss = async () => {
        throw new Error("network");
    };
    const element = await mountNotifications(t);
    await click(element, "Dismiss Album running");
    assert.deepEqual(calls, ["dismiss running"]);
    assert.match(element.textContent ?? "", /Album running/);
    assert.ok(element.querySelector('[role="alert"]'));
});

test("a failed dismissal leaves the active row available to retry", async (t) => {
    dismiss = async () => ({ success: false });
    const { element } = await mount(t, [
        row("external", { status: "processing", cancelAction: "unavailable" }),
    ]);
    await click(element, "Dismiss Album external");
    assert.ok(element.querySelector('[role="alert"]'));
    assert.equal(button(element, "Dismiss Album external").disabled, false);
    assert.deepEqual(calls, ["dismiss external", "refresh"]);
});

test("only offers cancel for supported jobs and describes dismissal separately", async (t) => {
    const { element } = await mount(t, [
        row("external", { status: "processing", cancelAction: "lidarr" }),
        row("shared", { cancelAction: "shared" }),
        row("legacy", { cancelAction: undefined }),
        row("worker", { cancelAction: "unavailable" }),
    ]);
    assert.match(element.textContent ?? "", /Manage in Lidarr/);
    assert.match(element.textContent ?? "", /approved request/i);
    assert.doesNotMatch(element.textContent ?? "", /Cancel all/);
    assert.equal(element.querySelectorAll("button").length, 1);
    await click(element, "Dismiss Album external");
    assert.deepEqual(calls, ["dismiss external", "refresh"]);
});

test("a pending job its worker has started can be dismissed, a queued one cannot", async (t) => {
    const { element } = await mount(t, [
        row("searching", {
            cancelAction: "unavailable",
            startedAt: new Date().toISOString(),
        }),
        row("queued", { cancelAction: "unavailable", startedAt: null }),
    ]);
    assert.match(
        element.textContent ?? "",
        /Dismissing keeps the transfer running/,
    );
    assert.match(element.textContent ?? "", /Cancellation unavailable/);
    assert.equal(element.querySelectorAll("button").length, 1);
    await click(element, "Dismiss Album searching");
    assert.deepEqual(calls, ["dismiss searching", "refresh"]);
});

test("the notification popup offers Dismiss for a started pending job only", async (t) => {
    const element = await mountNotifications(t);
    assert.throws(() => button(element, "Dismiss Album queued"));
    await click(element, "Dismiss Album searching");
    assert.deepEqual(calls, ["dismiss searching"]);
});

test("routes colliding bulk and library job IDs by row identity", async (t) => {
    bulk = async (jobId) => ({ jobId, status: "downloading" });
    const { element } = await mount(t, [
        row("same", { metadata: { currentSource: "youtube" } }),
        row("same", {
            subject: "Video",
            status: "downloading",
            cancelAction: undefined,
            metadata: { ytSidecarJob: true, currentSource: "youtube" },
        }),
        row("other", { status: "processing", cancelAction: "lidarr" }),
    ]);
    await click(element, "Cancel all");
    assert.deepEqual(calls, ["stop same", "bulk same", "refresh"]);
    assert.match(element.textContent ?? "", /Cancellation pending/);
    assert.doesNotMatch(element.textContent ?? "", /failed/i);
});

test("limits concurrent work, ignores repeated clicks and reports partial failure by name", async (t) => {
    const hold = Promise.withResolvers<void>();
    stop = async (id) => {
        await hold.promise;
        if (id === "2") throw new Error("private details");
        return { success: true, status: "cancelled" };
    };
    const rows = Array.from({ length: 7 }, (_, i) => row(String(i)));
    const { element, render } = await mount(t, rows);
    const all = button(element, "Cancel all");
    await React.act(async () => {
        all.click();
        all.click();
    });
    assert.deepEqual(calls, ["stop 0", "stop 1", "stop 2"]);
    assert.equal(button(element, "Cancel Album 1").disabled, true);
    assert.equal(
        element.querySelector("ul")?.getAttribute("aria-busy"),
        "true",
    );
    await React.act(async () => hold.resolve());
    assert.deepEqual(calls, [
        ...rows.map((job) => "stop " + job.id),
        "refresh",
    ]);
    await render([rows[2]]);
    assert.equal(
        element.querySelector("ul")?.getAttribute("aria-busy"),
        "false",
    );
    assert.match(
        element.querySelector('[role="alert"]')?.textContent ?? "",
        /Album 2/,
    );
    assert.doesNotMatch(element.textContent ?? "", /private details/);
    stop = async () => ({ success: true, status: "cancelled" });
    await click(element, "Cancel Album 2");
    assert.ok(!element.querySelector('[role="alert"]'));
});

test("does not treat a legacy delete or mismatched YouTube response as cancellation", async (t) => {
    stop = async () => ({ success: true, deleted: true });
    bulk = async () => ({ jobId: "wrong", status: "cancelled" });
    const { element } = await mount(t, [
        row("legacy"),
        row("video", { metadata: { ytSidecarJob: true } }),
    ]);
    await click(element, "Cancel all");
    const failures = element.querySelector('[role="alert"]')?.textContent ?? "";
    assert.match(failures, /Album legacy/);
    assert.match(failures, /Album video/);
});

test("a YouTube job that finished before cancellation is reported accurately", async (t) => {
    bulk = async (jobId) => ({ jobId, status: "completed" });
    const { element } = await mount(t, [
        row("video", { metadata: { ytSidecarJob: true } }),
    ]);
    await click(element, "Cancel Album video");
    assert.match(element.textContent ?? "", /already finished/i);
    assert.deepEqual(calls, ["bulk video", "refresh"]);
});

test("a session change stops the remaining requests and skips a stale refresh", async (t) => {
    const hold = Promise.withResolvers<void>();
    stop = async () => {
        await hold.promise;
        return { success: true, status: "cancelled" };
    };
    const { element } = await mount(
        t,
        ["a", "b", "c", "d", "e"].map((id) => row(id)),
    );
    await click(element, "Cancel all");
    session++;
    await React.act(async () => hold.resolve());
    assert.deepEqual(calls, ["stop a", "stop b", "stop c"]);
});

test("a rejected refresh does not turn a confirmed cancellation into a retry", async (t) => {
    refresh = async () => {
        throw new Error("private details");
    };
    const { element } = await mount(t, [row("a")]);
    await click(element, "Cancel Album a");
    assert.match(element.textContent ?? "", /refresh/i);
    assert.doesNotMatch(element.textContent ?? "", /private details/);
    assert.deepEqual(calls, ["stop a"]);
    assert.equal(
        element.querySelectorAll('button[aria-label="Cancel Album a"]').length,
        0,
    );
});
