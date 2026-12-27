import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const checker = fs.readFileSync(
    path.resolve(import.meta.dirname, "../backend-runtime-files.cjs"),
);
const routeSource = {
    "health.ts": "/**\n * @openapi\n * /health:\n *   get: {}\n */\n",
    "discover/index.ts":
        "/**\n * @openapi\n * /api/discover/{id}:\n *   get: {}\n */\n",
    "notes.ts": "/**\n * /not-documented:\n */\n",
    "__tests__/example.ts": "/**\n * @openapi\n * /test-only:\n */\n",
};
const completePaths = { "/health": {}, "/api/discover/{id}": {} };
const completeVocabulary = { terms: { chill: {} } };

function runChecker(t, { paths, vocabulary, routes = routeSource }) {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "soundspan-runtime-files-test-"),
    );
    t.after(() => fs.rmSync(directory, { recursive: true }));
    fs.mkdirSync(path.join(directory, "routes"));
    for (const [file, source] of [
        ...Object.entries(routes).map(([name, text]) => [
            `routes/${name}`,
            text,
        ]),
        ["description.json", JSON.stringify({ paths })],
        ["vocabulary.json", JSON.stringify(vocabulary)],
        [
            "dist/config/swagger.js",
            'exports.swaggerSpec = require("../../description.json");',
        ],
        [
            "dist/services/vibeVocabulary.js",
            'exports.loadVocabulary = () => require("../../vocabulary.json");',
        ],
    ]) {
        const target = path.join(directory, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, source);
    }
    return spawnSync(process.execPath, ["-", "routes"], {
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
    assert.match(result.stderr, /misses 2 of 2 paths/);
});

test("rejects an API description without one route file", (t) => {
    const result = runChecker(t, {
        paths: { "/api/discover/{id}": {} },
        vocabulary: completeVocabulary,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /misses 1 of 2 paths, for example \/health/);
});

test("rejects a missing or empty vocabulary", (t) => {
    for (const vocabulary of [null, { terms: {} }]) {
        const result = runChecker(t, { paths: completePaths, vocabulary });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /vocabulary is missing or empty/);
    }
});

test("rejects route source without documented paths", (t) => {
    const result = runChecker(t, {
        paths: completePaths,
        vocabulary: completeVocabulary,
        routes: {},
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /route source documents no paths/);
});
