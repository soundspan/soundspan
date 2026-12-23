import assert from "node:assert/strict";
import test from "node:test";
import {
    assessJourneys,
    requiredJourneys,
    type JourneyCase,
} from "../e2e/required/assessment";

function passing(file: string, title = "fixture title"): JourneyCase {
    return {
        file,
        title,
        expectedStatus: "passed",
        results: [{ status: "passed", retry: 0, duration: 10 }],
    };
}

const cases = requiredJourneys.flatMap(([file, , titles]) =>
    titles.map((title) => passing(file, title)),
);

test("accepts the required browser journeys and the layout suite on their first attempt", () => {
    assert.equal(cases.length, 36);
    const report = assessJourneys(cases);
    assert.equal(report.passed, true);
    assert.match(report.markdown, /Playback.*3\/3/);
    assert.match(report.markdown, /Podcast access.*3\/3/);
    assert.match(report.markdown, /Saved music.*7\/7/);
    assert.match(report.markdown, /Player layout.*18\/18/);
    for (const item of cases)
        assert.equal(report.markdown.includes(item.title), false);
});

test("rejects missing, duplicate, unexpected and empty browser suites", () => {
    const [, ...rest] = cases;
    for (const selection of [
        [],
        rest,
        [...rest, cases[2]],
        cases.slice(0, -1),
        [...cases, passing("other.ts")],
    ]) {
        assert.equal(assessJourneys(selection).passed, false);
    }
});

test("rejects incorrect outcomes, skips, retries and tests that never finished", () => {
    const [first, ...others] = cases;
    for (const status of [
        "failed",
        "timedOut",
        "interrupted",
        "skipped",
    ] as const) {
        const result = { status, retry: 0, duration: 0 };
        const failed = { ...first, results: [result] };
        assert.equal(assessJourneys([failed, ...others]).passed, false);
        assert.equal(
            assessJourneys([{ ...failed, expectedStatus: status }, ...others])
                .passed,
            false,
        );
        assert.equal(
            assessJourneys([
                {
                    ...failed,
                    results: [result, { ...first.results[0], retry: 1 }],
                },
                ...others,
            ]).passed,
            false,
        );
    }
    assert.equal(
        assessJourneys([{ ...first, results: [] }, ...others]).passed,
        false,
    );
    assert.equal(
        assessJourneys([
            { ...first, results: [{ ...first.results[0], retry: 1 }] },
            ...others,
        ]).passed,
        false,
    );
});

test("names each required case that did not pass, with its line", () => {
    const [first, second, ...others] = cases;
    const result = { status: "timedOut", retry: 0, duration: 5 } as const;
    const { markdown } = assessJourneys([
        { ...first, results: [{ ...result, errorLine: 42 }] },
        ...others,
    ]);
    assert.ok(markdown.includes(`- ${first.title}: timedOut at line 42\n`));
    assert.ok(markdown.includes(`- ${second.title}: did not run\n`));
    assert.equal(markdown.includes(others[0].title), false);
});

test("keeps fixture names and untrusted test metadata out of the summary", () => {
    const failure = { ...cases[0], title: "private title", results: [] };
    const report = assessJourneys([
        failure,
        ...cases.slice(1),
        passing("private file"),
    ]);
    assert.equal(report.passed, false);
    assert.doesNotMatch(report.markdown, /private|fixture title/);
    assert.match(report.markdown, /Session.*FAIL/);
    assert.match(report.markdown, /Playback.*PASS/);
    const duplicate = [...cases.slice(0, -1), cases[cases.length - 2]];
    assert.equal(assessJourneys(duplicate).passed, false);
});

test("rejects a replacement journey or layout case even when counts match", () => {
    for (const index of [4, cases.length - 1]) {
        const replacement = cases.with(index, {
            ...cases[index],
            title: "passes without testing the required behavior",
        });
        assert.equal(assessJourneys(replacement).passed, false);
    }
});
