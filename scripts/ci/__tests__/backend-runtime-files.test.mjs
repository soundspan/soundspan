import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const checker = fs.readFileSync(
    path.resolve(import.meta.dirname, "../backend-runtime-files.cjs"),
);
const completePaths = { "/health": {}, "/api/discover/current": {} };
const completeVocabulary = { terms: { chill: {} } };

function runChecker(t, { paths, vocabulary }) {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "soundspan-runtime-files-test-"),
    );
    t.after(() => fs.rmSync(directory, { recursive: true }));
    for (const [file, source] of [
        [
            "dist/config/swagger.js",
            `exports.swaggerSpec = ${JSON.stringify({ paths })};`,
        ],
        [
            "dist/services/vibeVocabulary.js",
            `exports.loadVocabulary = () => (${JSON.stringify(vocabulary)});`,
        ],
    ]) {
        const target = path.join(directory, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, source);
    }
    return spawnSync(process.execPath, ["-"], {
        cwd: directory,
        input: checker,
        encoding: "utf8",
        timeout: 30_000,
    });
}

test("accepts a complete backend", (t) => {
    const result = runChecker(t, {
        paths: completePaths,
        vocabulary: completeVocabulary,
    });
    assert.equal(result.status, 0, result.stderr);
});

test("rejects an empty API description", (t) => {
    const result = runChecker(t, { paths: {}, vocabulary: completeVocabulary });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /API description has 0 paths/);
});

test("rejects an API description without comments that the compiler drops", (t) => {
    const result = runChecker(t, {
        paths: { "/api/discover/current": {} },
        vocabulary: completeVocabulary,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /misses \/health/);
});

test("rejects a missing or empty vocabulary", (t) => {
    for (const vocabulary of [null, { terms: {} }]) {
        const result = runChecker(t, { paths: completePaths, vocabulary });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /vocabulary is missing or empty/);
    }
});
