import process from "node:process";
import { stripVTControlCharacters } from "node:util";

const input = await new Promise((resolve) => {
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
        buffer += chunk;
    });
    process.stdin.on("end", () => resolve(buffer));
});

process.stdout.write(input);

function fail(message) {
    console.error(`targeted coverage check failed: ${message}`);
    process.exit(1);
}

const lines = stripVTControlCharacters(input)
    .split(/\r?\n/)
    .map((line) => line.trim());
const start = lines.indexOf("ℹ start of coverage report");
const end = lines.indexOf("ℹ end of coverage report");
if (start < 0 || end <= start) fail("incomplete coverage report");
const summary = lines.slice(0, start);
if (!summary.includes("ℹ fail 0")) fail("one or more tests failed");

const requiredTests = [
    "getActivityPanelBadgeState keeps active badge when admin activity is the only signal",
    "resolveActivityTab uses notifications as the default fallback",
    "hasMyHistoryLink short-circuits when my-history is the first entry",
    "getImpactedHistoryCount returns the past-week count",
    "getImpactedHistoryCount returns the all-time count",
    "getImpactedHistoryCount preserves zero-valued weekly ranges",
];

for (const name of requiredTests) {
    if (!summary.some((line) => line.startsWith(`✔ ${name} (`)))
        fail(`missing passing test "${name}"`);
}

const files = [
    "activityPanelTabs.ts",
    "socialNavigation.ts",
    "playbackHistoryConfig.ts",
];
const rows = lines.slice(start + 1, end).map((line) =>
    line
        .replace(/^ℹ\s*/u, "")
        .split("|")
        .map((value) => value.trim()),
);

for (const file of files) {
    const matches = rows.filter((row) => row[0] === file);
    if (matches.length !== 1) fail(`expected one row for ${file}`);
    const [, line, branch, functions, uncovered] = matches[0];
    if (![line, branch, functions].every((value) => Number(value) === 100)) {
        fail(
            `${file} needs 100% lines, branches and functions (${line}/${branch}/${functions})`,
        );
    }
    if (uncovered !== "")
        fail(`${file} reported uncovered source lines (${uncovered})`);
}
console.log("targeted coverage check passed for all three modules");
