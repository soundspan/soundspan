import { globSync } from "node:fs";
import { resolve } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const directory = "packages/media-metadata-contract/test";
const index = resolve(directory, "index.test.js");

function accepted({ counts, success, file }) {
    const minimum = file === index ? 2 : 1;
    return (
        success &&
        counts.passed >= minimum &&
        counts.passed === counts.tests &&
        counts.skipped === 0 &&
        counts.todo === 0 &&
        counts.cancelled === 0
    );
}

function reject() {
    process.stderr.write(
        "Media contract checks require both index tests and a clean run in every test file.\n",
    );
    process.exitCode = 1;
}

function verifyContract() {
    const files = globSync(directory + "/*.test.js").map((file) =>
        resolve(file),
    );
    if (!files.includes(index)) return reject();
    const pending = new Set(files);
    let complete = false;
    let invalid = false;
    const stream = run({
        files,
        concurrency: 1,
        timeout: 10000,
        signal: AbortSignal.timeout(30000),
    });
    // Node excludes suite-level skips and TODOs from the summary counts.
    stream.on("test:pass", (result) => {
        if (result.skip || result.todo) invalid = true;
    });
    stream.on("test:fail", () => {
        invalid = true;
    });
    stream.on("test:summary", (summary) => {
        if (!accepted(summary)) return;
        if (summary.file) pending.delete(summary.file);
        else complete = true;
    });
    stream.once("end", () => {
        if (invalid || !complete || pending.size !== 0) reject();
    });
    stream.compose(spec).pipe(process.stdout);
}

verifyContract();
