import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
    mkdirSync,
    mkdtempSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";

const script = join(import.meta.dirname, "../check-function-size.mjs");
const registry = "scripts/ci/function-reviews.json";
const oversized = "function legacy() { " + "emit();".repeat(61) + " }";

test("input bounds apply to source changes, independently of cache and asset counts", (t) => {
    const { cwd, git, run, write } = repo(t);
    const oid = git("rev-parse", ":source.ts");
    const input = Array.from(
        { length: 12300 },
        (_, i) => `100644 ${oid}\tasset/${i}.txt\n`,
    ).join("");
    execFileSync("git", ["update-index", "--index-info"], {
        cwd,
        input,
        timeout: 5000,
    });
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    mkdirSync(join(cwd, ".npm"));
    write(".npm/generated.ts", "not a valid module");
    assert.equal(run().status, 0);
    git("add", "-f", ".npm/generated.ts");
    assert.equal(run().status, 1);
});

function register(git, write) {
    const entry = {
        file: "source.ts",
        name: "legacy",
        digest: createHash("sha256").update(oversized).digest("hex"),
        owner: "Library",
        invariant: "Single transaction",
        risk: "Contention",
        proof: "Lock tests",
        revisit: "Next schema revision",
    };
    write(registry, JSON.stringify({ exceptions: [entry], generated: [] }));
    git("add", registry);
    return ["--base", git("write-tree")];
}

test("removing an exception requires retiring the code or reducing the function", (t) => {
    const { cwd, git, run, write } = repo(t);
    const args = register(git, write);
    assert.equal(run(args).status, 0);
    write(registry, JSON.stringify({ exceptions: [], generated: [] }));
    assert.equal(run(args).status, 1);
    renameSync(join(cwd, "source.ts"), join(cwd, "moved.ts"));
    git("add", "-A");
    assert.equal(run(args).status, 1);
    write("moved.ts", "function legacy(){play();}");
    assert.equal(run(args).status, 0);
    rmSync(join(cwd, "moved.ts"));
    assert.equal(run(args).status, 0);
});

test("reviews cannot refer to untracked external locations or arbitrary data", (t) => {
    const { run, write } = repo(t);
    write("data.txt", "");
    write(
        registry,
        JSON.stringify({
            exceptions: [],
            generated: [
                {
                    file: "data.txt",
                    generator: "Example",
                    source: "data",
                    owner: "Team",
                    digest: createHash("sha256").update("").digest("hex"),
                },
            ],
        }),
    );
    assert.equal(run().status, 1);
});

function repo(t) {
    const cwd = mkdtempSync(join(tmpdir(), "soundspan-functions-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const git = (...args) =>
        execFileSync("git", args, {
            cwd,
            encoding: "utf8",
            timeout: 5000,
        }).trim();
    const write = (name, text) => writeFileSync(join(cwd, name), text);
    git("init", "--quiet");
    mkdirSync(join(cwd, "scripts/ci"), { recursive: true });
    write(registry, JSON.stringify({ exceptions: [], generated: [] }));
    write("source.ts", oversized + "\nfunction run(){play();}\n");
    git("add", ".");
    const base = git("write-tree");
    function run(args = ["--base", base]) {
        const result = spawnSync(process.execPath, [script, ...args], {
            cwd,
            encoding: "utf8",
            timeout: 10000,
        });
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        return result;
    }
    return { cwd, write, git, run, base };
}

test("compares renamed and unstaged functions, including unchanged oversized neighbors", (t) => {
    const { cwd, git, run, write } = repo(t);
    renameSync(join(cwd, "source.ts"), join(cwd, "moved file.ts"));
    git("add", "-A");
    write(
        "moved file.ts",
        "// moved\n" + oversized + "\nfunction run(){play(); pause();}\n",
    );
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /moved file\.ts.*run.*1 -> 2/);
    assert.doesNotMatch(result.stdout, /legacy/);
});

test("blocks an unchanged oversized helper only when it leaves test source", (t) => {
    const { cwd, git, run, write } = repo(t);
    mkdirSync(join(cwd, "src/__tests__"), { recursive: true });
    const original = "src/__tests__/helper.ts";
    const moved = "src/__tests__/moved.ts";
    write(original, oversized);
    git("add", original);
    const args = ["--base", git("write-tree")];

    git("mv", original, moved);
    const tests = run(args);
    assert.equal(tests.status, 0, tests.stderr);
    assert.doesNotMatch(tests.stdout, /legacy/);

    git("mv", moved, "src/helper.ts");
    const production = run(args);
    assert.equal(production.status, 1, production.stdout);
    assert.match(production.stdout, /\[block\] src\/helper\.ts:.*new -> 61/);
});

test("blocks edits of equal size and growth, and checks untracked test code", (t) => {
    const { run, write } = repo(t);
    write("source.ts", oversized.replace("emit()", "change()"));
    write(
        "extra.test.mjs",
        "export const work=()=>{" + "act();".repeat(62) + "}",
    );
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stdout, /source\.ts.*legacy.*61 -> 61/);
    assert.match(result.stdout, /extra\.test\.mjs.*work.*new -> 62/);
    assert.match(result.stderr, /split|exception/i);
    write("source.ts", oversized.replace("emit()", "first();second()"));
    assert.match(run().stdout, /legacy.*61 -> 62/);
});

test("rejects incomplete comparisons, oversized input and invalid syntax without source payloads", (t) => {
    const { run, write } = repo(t);
    for (const args of [
        ["--base", "1".repeat(40)],
        ["--base", "--help"],
        ["--skip"],
    ]) {
        const result = run(args);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /base|usage|git/i);
    }
    for (const text of [
        'const BROKEN="PRIVATE"',
        "x".repeat(2 * 1024 * 1024 + 1),
    ]) {
        write("bad.ts", text.startsWith("const") ? text + " +" : text);
        const result = run();
        assert.equal(result.status, 1);
        assert.match(result.stderr, /bad\.ts/);
        assert.doesNotMatch(result.stderr + result.stdout, /PRIVATE/);
    }
});

test("refuses linked files and expired exceptions", (t) => {
    const { cwd, write, run } = repo(t);
    const link = join(cwd, "elsewhere.ts");
    symlinkSync("source.ts", link);
    assert.equal(run().status, 1);
    rmSync(link);
    write(
        registry,
        JSON.stringify({
            exceptions: [
                {
                    file: "source.ts",
                    name: "legacy",
                    owner: "Owner",
                    invariant: "Atomic group",
                    risk: "Timing",
                    proof: "Real time",
                    revisit: "Module split",
                    digest: "a".repeat(64),
                },
            ],
            generated: [],
        }),
    );
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /stale/i);
});

test("reviews an oversized test callback and blocks the same production body", (t) => {
    const { cwd, run, write } = repo(t);
    const body = 'describe("thing", () => {' + "emit();".repeat(61) + "});";
    mkdirSync(join(cwd, "src/__tests__"), { recursive: true });
    write("src/__tests__/thing.test.ts", body);
    const tests = run();
    assert.equal(tests.status, 0, tests.stderr);
    assert.match(
        tests.stdout,
        /\[review\] src\/__tests__\/thing\.test\.ts:.*new -> 61/,
    );

    write("source.ts", body);
    const production = run();
    assert.equal(production.status, 1);
    assert.match(production.stdout, /\[block\] source\.ts:.*new -> 61/);
});
