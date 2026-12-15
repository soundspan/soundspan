import assert from "node:assert/strict";
import { mock, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

let accepted = true;
const playAudiobook = mock.fn(
    (book: { progress: { currentTime: number } }) => Boolean(book) && accepted,
);
const saveProgress = mock.fn();
const report = mock.fn();
const seek = mock.fn();
mock.module("@/lib/audio-context", {
    exports: {
        useAudioControls: () => ({ playAudiobook, seek, saveProgress }),
        useAudioState: () => ({
            currentAudiobook: { id: "previous" },
            playbackType: "audiobook",
        }),
        usePlaybackStatus: () => ({ isPlaying: true }),
    },
});
mock.module("@/lib/audio-playback-context", {
    exports: { usePlaybackProgress: () => ({ currentTime: 15 }) },
});
mock.module("@/lib/toast-context", {
    exports: { useToast: () => ({ toast: { error: report } }) },
});
test("choosing a chapter on another book never seeks the outgoing book", async () => {
    const { useAudiobookActions } =
        await import("../../features/audiobook/hooks/useAudiobookActions");
    function Probe() {
        const { seekToChapter } = useAudiobookActions(
            "target",
            {
                id: "target",
                title: "new",
                author: "",
                duration: 100,
                coverUrl: null,
                sectionKind: "chapters",
                sections: [],
                sectionsPlayable: true,
            },
            () => {},
        );
        seekToChapter(30);
        return null;
    }
    renderToStaticMarkup(React.createElement(Probe));
    assert.equal(seek.mock.callCount(), 0);
    assert.equal(
        playAudiobook.mock.calls[0].arguments[0].progress.currentTime,
        30,
    );
    assert.equal(saveProgress.mock.calls[0].arguments[0].id, "target");
    accepted = false;
    renderToStaticMarkup(React.createElement(Probe));
    assert.equal(saveProgress.mock.callCount(), 1);
});

mock.module("next/navigation", { exports: { useRouter: () => ({}) } });
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
mock.module("@/hooks/useQueries", { exports: { queryKeys: {} } });
test("a declined podcast completion reports failure without rejecting the click", async () => {
    const { usePodcastActions } =
        await import("../../features/podcast/hooks/usePodcastActions");
    let complete:
        | ReturnType<typeof usePodcastActions>["handleMarkEpisodeComplete"]
        | undefined;
    function Probe() {
        complete = usePodcastActions("show").handleMarkEpisodeComplete;
        return null;
    }
    renderToStaticMarkup(
        React.createElement(
            QueryClientProvider,
            { client: new QueryClient() },
            React.createElement(Probe),
        ),
    );
    assert.ok(complete);
    await complete("episode", 100);
    assert.equal(report.mock.callCount(), 1);
});
