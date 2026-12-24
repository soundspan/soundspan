import assert from "node:assert/strict";
import { after, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/podcasts" });
after(() => GlobalRegistrator.unregister());

const show = (currentTime: number) =>
    Response.json({
        episodes: [{ id: "one", progress: { currentTime, isFinished: false } }],
    });

test("a lookup never joins a show request that started earlier", async (t) => {
    const { api } = await import("../../lib/api");
    const { loadQueuedEpisode } = await import("../../lib/audio/queuedEpisode");
    const older = Promise.withResolvers<Response>();
    const replies = [() => older.promise, async () => show(900)];
    const signals: (AbortSignal | null | undefined)[] = [];
    t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => {
        signals.push(init.signal);
        return replies.shift()!();
    });

    const page = api.getPodcast("show");
    const found = await new Promise<number | undefined>((resolve) => {
        loadQueuedEpisode({ podcastId: "show", episodeId: "one" }, (progress) =>
            resolve(progress?.currentTime),
        );
    });
    assert.equal(found, 900);
    assert.equal(signals.length, 2);
    older.resolve(show(600));
    assert.equal((await page).episodes[0].progress.currentTime, 600);

    replies.push(() => new Promise<Response>(() => {}));
    const lookup = loadQueuedEpisode(
        { podcastId: "show", episodeId: "one" },
        () => assert.fail("a cancelled lookup has no answer"),
    );
    await new Promise((resolve) => setImmediate(resolve));
    lookup.cancel();
    assert.equal(signals[2]?.aborted, true);
});
