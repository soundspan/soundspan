import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const runner = resolve(import.meta.dirname, "../check-media-contract.mjs");
const cases =
    'const test = require("node:test");\ntest("first",()=>{});\ntest("second",()=>{});\n';

function check(source, extra) {
    const cwd = mkdtempSync(join(tmpdir(), "soundspan-contract-"));
    try {
        const dir = join(cwd, "packages/media-metadata-contract/test");
        mkdirSync(dir, { recursive: true });
        if (source !== undefined)
            writeFileSync(join(dir, "index.test.js"), source);
        if (extra !== undefined)
            writeFileSync(join(dir, "extra.test.js"), extra);
        const result = spawnSync(process.execPath, [runner], {
            cwd,
            env: {},
            encoding: "utf8",
            timeout: 5000,
        });
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        return result;
    } finally {
        rmSync(cwd, { recursive: true, force: true });
    }
}

test("runs compiled-contract tests and discovers additional test files", () => {
    const result = check(cases, cases);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /pass 4\b/);
    assert.match(result.stdout, /skipped 0\b/);
});

test("fails when collection is empty, incomplete or replaced by unrelated tests", () => {
    for (const input of [
        [],
        [""],
        ['require("node:test")("one",()=>{})'],
        [undefined, cases],
        [cases, ""],
    ]) {
        const result = check(...input);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /media contract/i);
    }
});

test("rejects skipped, pending and failed cases even after two passes", () => {
    for (const added of [
        'test.skip("skip",()=>{});',
        'test.todo("pending");',
        'test.describe.skip("skip suite",()=>{test("child",()=>{})});',
        'test.describe.todo("pending suite",()=>{});',
        'test.describe.todo("pending suite",()=>{throw Error("pending")});',
        'test("fail",()=>{throw Error("failure")});',
    ]) {
        const result = check(cases, cases + added);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /media contract/i);
    }
});
