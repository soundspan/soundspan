import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React from "react";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(async () => GlobalRegistrator.unregister());

const actions: string[] = [];
const state = {
    type: "track" as string | null,
    playing: false,
    volume: 0.5,
    tv: false,
};
const controls = {
    pause: () => actions.push("pause"),
    resume: () => actions.push("resume"),
    previous: () => actions.push("previous"),
    next: () => actions.push("next"),
    toggleMute: () => actions.push("mute"),
    toggleShuffle: () => actions.push("shuffle"),
    skipForward: (s: number) => actions.push("forward " + s),
    skipBackward: (s: number) => actions.push("back " + s),
    setVolume: (level: number) => actions.push("volume " + level),
};

mock.module("@/lib/tv-utils", { exports: { useIsTV: () => state.tv } });
mock.module("@/lib/audio-context", {
    exports: {
        useAudioState: () => ({ playbackType: state.type }),
        useAudioVolumeMode: () => ({ volume: state.volume }),
        usePlaybackStatus: () => ({ isPlaying: state.playing }),
        useAudioControls: () => controls,
    },
});

beforeEach(() => {
    actions.length = 0;
    Object.assign(state, {
        type: "track",
        playing: false,
        volume: 0.5,
        tv: false,
    });
});

async function mount(t: TestContext) {
    const { useKeyboardShortcuts } =
        await import("../../hooks/useKeyboardShortcuts");
    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    function Shortcuts() {
        useKeyboardShortcuts();
        return null;
    }
    const render = () =>
        React.act(async () => root.render(React.createElement(Shortcuts)));
    t.after(async () => {
        await React.act(async () => root.unmount());
        host.remove();
    });
    await render();
    return render;
}

function press(
    key: string,
    target: EventTarget = document.body,
    init: KeyboardEventInit = {},
) {
    const event = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
    });
    target.dispatchEvent(event);
    return event.defaultPrevented;
}

test("Space belongs to the focused button or widget, including children", async (t) => {
    await mount(t);
    const host = document.createElement("div");
    document.body.append(host);
    t.after(() => host.remove());
    host.innerHTML =
        '<button><span>Play</span></button><div role="button"></div><details><summary>View</summary></details><div role="slider"></div>';
    for (const control of host.querySelectorAll("button,span,[role],summary")) {
        assert.equal(press(" ", control), false);
    }
    assert.deepEqual(actions, []);
});

test("shortcuts leave fields, handled keys, composition and system commands alone", async (t) => {
    await mount(t);
    const host = document.createElement("div");
    document.body.append(host);
    t.after(() => host.remove());
    host.innerHTML =
        '<input><textarea></textarea><select></select><div contenteditable="true"><span>Text</span></div>';
    for (const field of host.querySelectorAll("*")) {
        assert.equal(press("ArrowLeft", field), false);
        press("n", field);
    }
    host.addEventListener("keydown", (e) => e.preventDefault(), { once: true });
    press("n", host);
    press("p", host, { ctrlKey: true });
    press("s", host, { metaKey: true });
    press("n", host, { isComposing: true });
    assert.equal(press("ArrowRight", host, { altKey: true }), false);
    assert.deepEqual(actions, []);
});

test("ordinary playback keys use current media, volume and playback state", async (t) => {
    const render = await mount(t);
    for (const key of [
        " ",
        "ArrowRight",
        "ArrowLeft",
        "ArrowUp",
        "ArrowDown",
    ]) {
        assert.equal(press(key), true);
    }
    for (const key of ["n", "p", "m", "S"]) press(key);
    press("P", document.body, { shiftKey: true });
    assert.deepEqual(actions, [
        "resume",
        "forward 10",
        "back 10",
        "volume 0.6",
        "volume 0.4",
        "next",
        "previous",
        "mute",
        "shuffle",
    ]);
    actions.length = 0;
    Object.assign(state, { playing: true, type: "podcast", volume: 0.98 });
    await render();
    for (const key of [" ", "ArrowUp", "ArrowLeft", "p", "n", "s"]) press(key);
    assert.deepEqual(actions, ["pause", "volume 1", "back 10"]);
});

test("TV and empty player leave the window alone", async (t) => {
    const render = await mount(t);
    state.tv = true;
    await render();
    assert.equal(press(" "), false);
    Object.assign(state, { tv: false, type: null });
    await render();
    assert.equal(press(" "), false);
    assert.deepEqual(actions, []);
});
