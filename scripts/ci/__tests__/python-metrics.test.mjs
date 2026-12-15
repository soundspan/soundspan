import assert from "node:assert/strict";
import { test } from "node:test";
import { measurePython } from "../python-metrics.mjs";

const source = [
    "raise RuntimeError('must never run')",
    "class Example:",
    "    @decorate('♫')",
    "    async def run(self):",
    "        'method docs'",
    "        def task():",
    "            return 1",
    "        if not self.ready:",
    "            return None",
    "        await call(task, lambda row: row.id)",
    "        return True",
].join("\n");

test("measures Python methods, nested definitions and lambdas without executing a module", () => {
    const rows = measurePython("worker.py", source);
    assert.deepEqual(
        rows.map(({ name, start, end, logical }) => [
            name,
            start,
            end,
            logical,
        ]),
        [
            ["Example.run", 3, 11, 5],
            ["Example.run.task", 6, 7, 1],
            ["Example.run.lambda", 10, 10, 1],
        ],
    );
    assert.match(rows[0].digest, /^[a-f0-9]{64}$/);
    const changed = measurePython("worker.py", source.replace("♫", "☁"));
    assert.notEqual(changed[0].digest, rows[0].digest);
    assert.equal(changed[1].digest, rows[1].digest);
});

test("counts semicolon-separated Python statements and single-line definitions", () => {
    const rows = measurePython(
        "test_worker.py",
        "def packed(): " + "action();".repeat(61) + "\n",
    );
    assert.equal(rows[0].logical, 61);
    assert.equal(rows[0].end, 1);
});

test("fails on invalid Python without printing input", () => {
    assert.throws(
        () => measurePython("bad.py", "def bad(PRIVATE"),
        (error) =>
            /bad.py/.test(error.message) && !error.message.includes("PRIVATE"),
    );
});
