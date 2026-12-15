import assert from "node:assert/strict";
import { test } from "node:test";
import { measureScript } from "../function-metrics.mjs";

function summary(text, file = "example.ts") {
    return measureScript(file, text).map(({ name, logical, start, end }) => [
        name,
        logical,
        start,
        end,
    ]);
}

test("separates declarations, control flow and nested callbacks from physical span", () => {
    const text = [
        "function process(rows) {",
        "  // comments are not statements",
        "  const a = 1, b = 2;",
        "  if (!rows) return [];",
        "  const values = rows.map((row) => {",
        "    const id = row.id;",
        "    return id;",
        "  });",
        "  function first() { return values[0]; }",
        "  return first();",
        "}",
    ].join("\n");
    assert.deepEqual(summary(text), [
        ["process", 7, 1, 11],
        ["process.map callback", 2, 5, 8],
        ["process.first", 1, 9, 9],
    ]);
});

test("includes decorated methods, accessors and constructors, ignoring overload signatures", () => {
    const text = [
        "class Service {",
        "  constructor(readonly id: string) { check(id); }",
        "  @track()",
        "  run() { return this.id; }",
        "  get count() { return 1; }",
        "  set count(n) { if (n) this.run(); }",
        "}",
        "function load(id:string):string;",
        "function load(id:any){return id;}",
    ].join("\n");
    assert.deepEqual(summary(text), [
        ["Service.constructor", 1, 2, 2],
        ["Service.run", 1, 3, 4],
        ["Service.get count", 1, 5, 5],
        ["Service.set count", 2, 6, 6],
        ["load", 1, 9, 9],
    ]);
});

test("counts each JSX expression body once and keeps hooks and delegates separate", () => {
    const text = [
        "const App = () => (",
        "  <button onClick={() => submit()}>",
        "    Send",
        "  </button>",
        ");",
        "const usePage = function() { useEffect(()=>{}, []); return null; };",
    ].join("\n");
    assert.deepEqual(summary(text, "app.tsx"), [
        ["App", 1, 1, 5],
        ["App.onClick", 1, 2, 2],
        ["usePage", 2, 6, 6],
        ["usePage.useEffect callback", 0, 6, 6],
    ]);
});

test("ignores type-only declarations and counts packed statements in scripts and tests", () => {
    const text = "const work = () => {check();".concat(
        "read();".repeat(60),
        "};",
    );
    for (const file of [
        "unit.test.ts",
        "unit.generated.ts",
        "unit.mjs",
        "unit.cts",
        "unit.jsx",
    ]) {
        assert.deepEqual(summary(text, file), [["work", 61, 1, 1]]);
    }
    assert.deepEqual(
        summary("function f(){type X = string;interface Data{};return 1;}"),
        [["f", 1, 1, 1]],
    );
});

test("identity follows the function through line shifts but changes with its body", () => {
    const work = "async function task() { await run(); }";
    const digest = (value) => measureScript("task.js", value)[0].digest;
    assert.match(digest(work), /^[a-f0-9]{64}$/);
    assert.equal(digest(work), digest("\n// header\n" + work));
    assert.notEqual(digest(work), digest(work.replace("run", "stop")));
});

test("rejects parse failures without echoing source literals", () => {
    assert.throws(
        () => measureScript("broken.ts", 'function bad(){const x = "PRIVATE"'),
        (error) =>
            /broken.ts/.test(error.message) &&
            !error.message.includes("PRIVATE"),
    );
});
