import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(
    new URL("../../scripts/check-targeted-coverage.mjs", import.meta.url),
);
const report = `✔ getActivityPanelBadgeState keeps active badge when admin activity is the only signal (1ms)
✔ resolveActivityTab uses notifications as the default fallback (1ms)
✔ hasMyHistoryLink short-circuits when my-history is the first entry (1ms)
✔ getImpactedHistoryCount returns the past-week count (1ms)
✔ getImpactedHistoryCount returns the all-time count (1ms)
✔ getImpactedHistoryCount preserves zero-valued weekly ranges (1ms)
ℹ fail 0
ℹ start of coverage report
ℹ  activityPanelTabs.ts | 100.00 | 100.00 | 100.00 |
ℹ  socialNavigation.ts | 100.00 | 100.00 | 100.00 |
ℹ  playbackHistoryConfig.ts | 100.00 | 100.00 | 100.00 |
ℹ end of coverage report`;

function verifyReport(input: string, expected: number) {
    const result = spawnSync(process.execPath, [checker], {
        input,
        encoding: "utf8",
        timeout: 5000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, expected, result.stderr || result.stdout);
}

test("accepts the three fully covered modules", () => verifyReport(report, 0));

const drift = [
    ["a missing branch", "| 100.00 | 100.00 |", "| 100.00 | 97.73 |"],
    ["an invalid branch count", "| 100.00 | 100.00 |", "| 100.00 | n/a |"],
    ["missing lines", "| 100.00 |", "| 99.07 |"],
    ["a reported uncovered line", "100.00 |\n", "100.00 | 22\n"],
    [
        "a skipped required test",
        "✔ resolveActivityTab",
        "﹣ resolveActivityTab",
    ],
    ["a missing module", "socialNavigation.ts", "other.ts"],
    ["a failed test", "fail 0", "fail 1"],
    ["a truncated report", "end of coverage report", ""],
] as const;

for (const [label, from, to] of drift) {
    test("rejects " + label, () => verifyReport(report.replace(from, to), 1));
}
