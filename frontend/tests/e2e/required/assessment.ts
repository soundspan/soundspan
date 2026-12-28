import type { TestCase, TestResult } from "@playwright/test/reporter";

/** The subset of browser results used to check coverage without retaining error payloads. */
export interface JourneyCase {
    file: string;
    title: string;
    expectedStatus: TestCase["expectedStatus"];
    results: ReadonlyArray<
        Pick<TestResult, "status" | "retry" | "duration"> & {
            /** Line in the test file where the first error surfaced. */
            errorLine?: number;
        }
    >;
}

/** Required suite-relative paths and test identities. A matching count alone is insufficient. */
export const requiredJourneys = [
    [
        "required/session.journey.ts",
        "Session",
        [
            "login rejects invalid credentials, survives reload and protects the last route after logout",
        ],
    ],
    [
        "required/playback.journey.ts",
        "Playback",
        [
            "native audio advances, pauses, seeks, resumes and changes tracks",
            "pausing during a delayed track load prevents autoplay until Play",
            "mini-player keyboard controls operate independently of full player",
        ],
    ],
    [
        "required/queue.journey.ts",
        "Queue",
        ["restores a saved queue and seek position only for its owner"],
    ],
    [
        "required/continue.journey.ts",
        "Continue on another device",
        [
            "a second device continues the paused occurrence without changing the first",
        ],
    ],
    [
        "required/provider.journey.ts",
        "Provider failure",
        [
            "an unavailable source gives way to the next playable queue entry within the retry limit",
        ],
    ],
    [
        "required/import.journey.ts",
        "Playlist import",
        ["M3U import keeps file order and retries a failed submission"],
    ],
    [
        "required/podcast.journey.ts",
        "Podcast access",
        [
            "keyboard navigation opens the focused podcast without a subscription",
            "mobile pages allow zoom and keep genre links within the viewport",
            "genre pagination preserves focus across a failed page and retry",
        ],
    ],
    [
        "required/deviceLibrary.journey.ts",
        "Saved music",
        [
            "a saved album plays, seeks and advances after a cold start without a server",
            "reconnecting twice delivers each offline play once",
            "sign-out keeps saved music locked or removes it",
            "an evicted file is marked and skipped, and a full queue keeps playing",
            "an interrupted save is never playable and continues where it stopped",
            "a full device stops the save and keeps finished tracks",
            "a browser without a secure context explains why it cannot save",
        ],
    ],
    [
        "required/contentPolicy.journey.ts",
        "Content policy",
        [
            "external artwork loads through the server under the enforced policy",
            "a missing playlist song plays its Deezer preview under the enforced policy",
        ],
    ],
    [
        "required/windowButtons.journey.ts",
        "Desktop window buttons",
        [
            "the top bar sits below window buttons on the right",
            "the top bar sits below window buttons on the left",
            "the top bar clears the window buttons at any text size",
            "a browser tab keeps its layout and has no drag area",
            "the skip link and a toast stay below the window buttons",
            "menus, panels and dialogs open below the window buttons",
            "the full-screen player opens below the window buttons",
            "stream info stays below the window buttons in a short window",
            "the full-screen Vibe map opens below the window buttons",
            "the login page moves the window",
        ],
    ],
    [
        "playerLayout.spec.ts",
        "Player layout",
        [
            "stream info opens above the mini-player on a narrow screen",
            "desktop stream info accepts keyboard and hover without changing playback",
            "stream info closes before the desktop overlay",
            "keyboard focus keeps hovered stream info open after the pointer leaves",
            "desktop volume opens on keyboard focus and returns to mute on Escape",
            "wide touchscreens can adjust the whole volume range",
            "group members open by keyboard and leave the tab order on dismissal",
            "desktop transport stays centered with quality and Vibe controls",
            "desktop player buttons accept near misses at 1025px",
            "desktop player buttons accept near misses at 1440px",
            "a hovered track action stays out of the stream badge row above it",
            "only empty space in the desktop bar opens the overlay",
            "overlay stays onscreen while opening at 390px",
            "overlay stays onscreen while opening at 1440px",
            "overlay controls clear the tabs at 320×568",
            "overlay controls clear the tabs at 568×320",
            "overlay controls clear the tabs at 844×390",
            "track actions stay in place as features load at 390px",
            "track actions stay in place as features load at 1080px",
            "track actions stay in place as features load at 1440px",
            "track actions stay in place as stream quality loads at 1080px",
            "restored player stays usable through playback and overlay at 390px",
            "restored player stays usable through playback and overlay at 1080px",
        ],
    ],
] as const;

function passedOnce(test: JourneyCase): boolean {
    const [result] = test.results;
    return (
        test.expectedStatus === "passed" &&
        test.results.length === 1 &&
        result?.retry === 0 &&
        result.status === "passed"
    );
}

/** Name a failed case by its required title. Error text stays private. */
function describeFailure(title: string, group: readonly JourneyCase[]): string {
    const result = group.find((item) => item.title === title)?.results[0];
    if (!result) return `- ${title}: did not run`;
    const line = result.errorLine ? ` at line ${result.errorLine}` : "";
    return `- ${title}: ${result.status}${line}`;
}

function inspectGroup(
    cases: readonly JourneyCase[],
    [file, name, titles]: (typeof requiredJourneys)[number],
) {
    const group = cases.filter((item) => item.file === file);
    const count = titles.length;
    const failed = titles.filter(
        (title) =>
            !group.some((item) => item.title === title && passedOnce(item)),
    );
    const passed = count - failed.length;
    const ok = group.length === count && passed === count;
    const duration = group.reduce(
        (ms, item) => ms + (item.results[0]?.duration ?? 0),
        0,
    );
    return {
        ok,
        failures: failed.map((title) => describeFailure(title, group)),
        row: `| ${name} | ${ok ? "PASS" : "FAIL"} | ${passed}/${count} | ${Math.round(duration)} ms |`,
    };
}

/** Require an exact first-attempt pass for each selected case. Print only fixed labels and numeric counts. */
export function assessJourneys(cases: readonly JourneyCase[]) {
    const expected = requiredJourneys.reduce(
        (sum, [, , titles]) => sum + titles.length,
        0,
    );
    const selection = cases.slice(0, expected + 1);
    const groups = requiredJourneys.map((rule) =>
        inspectGroup(selection, rule),
    );
    const passed =
        cases.length === expected && groups.every((group) => group.ok);
    const failures = groups.flatMap((group) => group.failures);
    const markdown = [
        "## Required Chromium journeys",
        "",
        "| Journey | Result | Passed / required | First attempt |",
        "| --- | --- | ---: | ---: |",
        ...groups.map((group) => group.row),
        "",
        ...(failures.length > 0 ? ["Not passed:", "", ...failures, ""] : []),
        `Collected ${cases.length} of ${expected} required tests. Each must pass once without a retry.`,
        "",
    ].join("\n");
    return { passed, markdown };
}
