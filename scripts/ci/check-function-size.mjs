import {
    comparisonBase,
    currentSource,
    language,
    previousReviews,
    previousSource,
    reviewedFiles,
    testSource,
} from "./function-files.mjs";
import { measureScript } from "./function-metrics.mjs";
import { measurePython } from "./python-metrics.mjs";
import {
    readReviews,
    generatedSource,
    compareFunctions,
    validateReviews,
} from "./function-review.mjs";

const registry = "scripts/ci/function-reviews.json";

function scan(base, file, from, records, prior) {
    const text = currentSource(file);
    if (generatedSource(records, file, text)) return [];
    const measure = language(file) === "python" ? measurePython : measureScript;
    const after = measure(file, text);
    validateReviews(file, from, after, records, prior);
    const isTest = testSource(file);
    const entersProduction = from && !isTest && testSource(from);
    const before =
        from && !prior.generated.has(from) && !entersProduction
            ? measure(from, previousSource(base, from))
            : [];
    return compareFunctions(file, before, after, records, isTest);
}

function format(row) {
    const { file, before, after, decision, ambiguous } = row;
    const missing = ambiguous ? "ambiguous" : "new";
    const span = (unit) => unit.end - unit.start + 1;
    const logical = `${before?.logical ?? missing} -> ${after.logical}`;
    const lines = `${before ? span(before) : missing} -> ${span(after)}`;
    const digest = decision === "block" ? " sha256=" + after.digest : "";
    return `[${decision}] ${file}:${after.start} ${after.name} statements ${logical} lines ${lines}${digest}`;
}

function main() {
    const base = comparisonBase(process.argv.slice(2));
    const records = readReviews(JSON.parse(currentSource(registry)));
    const prior = readReviews(previousReviews(base, registry));
    const files = reviewedFiles(base, records, prior);
    let changed = 0;
    let blocked = 0;
    for (const [file, from] of files) {
        const rows = scan(base, file, from, records, prior);
        for (const row of rows) {
            changed++;
            if (row.decision === "block") blocked++;
            console.log(format(row));
        }
    }
    console.log(
        `Function review checked ${files.size} files, ${changed} changed implementations and ${blocked} blockers.`,
    );
    if (blocked)
        throw new Error(
            "Split functions over 60 statements or document an exact exception. Oversized functions cannot grow.",
        );
}

try {
    main();
} catch (error) {
    console.error(
        "Function review failed.",
        error instanceof Error && error.constructor === Error
            ? error.message
            : "Invalid source or review data",
    );
    process.exitCode = 1;
}
