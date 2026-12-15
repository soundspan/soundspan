import assert from "node:assert/strict";
import { test } from "node:test";
import { measureScript } from "../function-metrics.mjs";
import {
    compareFunctions,
    readReviews,
    generatedSource,
} from "../function-review.mjs";

const file = "backend/src/test.ts";
const unit = (logical, symbol = "work", body = 0) => ({
    name: symbol,
    logical,
    start: 2,
    end: 5,
    digest: body.toString(16).padStart(64, "0"),
});
const review = {
    file,
    name: "work",
    digest: unit(65, "work", 5).digest,
    owner: "Library",
    invariant: "One atomic group",
    risk: "Longer state handling",
    proof: "Grouping regression test",
    revisit: "Split when the group model changes",
};

function changes(before, after, exceptions = []) {
    const records = readReviews({ exceptions, generated: [] });
    return compareFunctions(file, before, after, records);
}

test("reports target and review gates independently of long physical spans", () => {
    const rows = changes(
        [],
        [
            unit(30),
            unit(31, "other"),
            unit(60, "third"),
            unit(61, "fourth"),
            { ...unit(1, "long"), end: 250 },
        ],
    );
    assert.deepEqual(
        rows.map((row) => row.decision),
        ["ok", "review", "review", "block", "inspect"],
    );
    assert.equal(rows[4].after.logical, 1);
    assert.equal(rows[4].after.end, 250);
});

test("unchanged bodies keep their allowance once, independent of ordering and line shifts", () => {
    const a = unit(93, "read", 1);
    const b = unit(62, "read", 2);
    const updated = unit(65, "read", 3);
    const rows = changes([a, b], [updated, { ...a, start: 22, end: 25 }]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].before.logical, 62);
    assert.equal(rows[0].after.logical, 65);
    assert.equal(rows[0].decision, "block");
    assert.equal(changes([a], [a, a])[0].decision, "block");
    assert.equal(
        changes([a], [{ ...a, name: "renamed" }])[0].decision,
        "block",
    );
});

test("only complete reviews cover the named implementation and never permit baseline growth", () => {
    const candidate = unit(65, "work", 5);
    const old = unit(80, "work", 2);
    assert.equal(changes([old], [candidate])[0].decision, "block");
    assert.equal(
        changes([old], [candidate], [review])[0].decision,
        "exception",
    );
    assert.equal(
        changes([unit(63, "work", 3)], [candidate], [review])[0].decision,
        "block",
    );
    assert.equal(
        changes([], [candidate, candidate], [review])[1].decision,
        "block",
    );
    assert.equal(
        changes([candidate], [candidate, candidate], [review])[0].decision,
        "block",
    );
    for (const key of Object.keys(review)) {
        assert.throws(
            () => changes([], [candidate], [{ ...review, [key]: " " }]),
            /review/i,
        );
    }
    assert.throws(
        () => changes([], [candidate], [review, review]),
        /duplicate/i,
    );
});

test("growth stays with the class even when two methods switch positions", () => {
    const method = (name, n) =>
        "class " + name + "{run(){" + "emit();".repeat(n) + "}}";
    const old = measureScript(file, method("A", 90) + method("B", 62));
    const next = measureScript(file, method("B", 70) + method("A", 60));
    const rows = changes(old, next, [
        { ...review, name: next[0].name, digest: next[0].digest },
    ]);
    assert.equal(rows[0].decision, "block");
    assert.equal(rows[0].before.logical, 62);
    assert.equal(rows[1].before.logical, 90);
    assert.equal(rows[1].decision, "review");
});

test("identically named callbacks cannot borrow a higher baseline after reordering", () => {
    const before = [unit(90, "work", 2), unit(62, "work", 3)];
    const next = [unit(65, "work", 5), unit(60, "work", 1)];
    assert.equal(changes(before, next, [review])[0].decision, "block");
});

test("one prior callback does not provide old measurements for two changed ones", () => {
    const old = [unit(20, "map callback", 2)];
    const changed = [unit(12, "map callback", 4), unit(10, "map callback", 6)];
    const rows = changes(old, changed);
    assert.equal(rows.length, 2);
    for (const row of rows) {
        assert.equal(row.ambiguous, true);
        assert.equal(row.before, undefined);
    }
});

test("generated and hand-written review records cannot cover the same path", () => {
    const generated = [
        {
            file,
            owner: "Team",
            source: "schema",
            generator: "generate",
            digest: review.digest,
        },
    ];
    assert.throws(
        () => readReviews({ generated, exceptions: [review] }),
        /review/i,
    );
});

test("a generated-looking filename alone never exempts code from review", () => {
    const name = "out.generated.ts";
    const record = {
        file: name,
        digest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        source: "media.yml",
        generator: "schema build",
        owner: "Library",
    };
    const records = readReviews({ exceptions: [], generated: [record] });
    assert.equal(generatedSource(records, name, ""), true);
    assert.equal(generatedSource(records, "other.ts", ""), false);
    assert.throws(
        () => generatedSource(records, name, "more code"),
        /generated/i,
    );
    assert.throws(
        () =>
            readReviews({
                generated: [{ ...record, generator: "" }],
                exceptions: [],
            }),
        /review/i,
    );
});
