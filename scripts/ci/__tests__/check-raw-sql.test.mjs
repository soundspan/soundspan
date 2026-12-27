import assert from "node:assert/strict";
import { test } from "node:test";
import { approvedSites, checkRawSql, findRawSql } from "../raw-sql.mjs";

const contract = "    - **Locks** — row locks.\n    - **Search** — ranking.\n";
const file = "backend/src/services/locks.ts";
const lock = "tx.$queryRaw`SELECT 1 FOR UPDATE`";
const code = `async function take(tx) { return ${lock}; }`;
const list = { Locks: { [file]: { take: 1 } } };

function review(sources, sites = list) {
    const files = new Map(Object.entries(sources));
    return checkRawSql(files.keys(), (path) => files.get(path), sites, contract)
        .problems;
}

test("accepts listed calls, type names, comments and plain text", () => {
    const quiet =
        '// prisma.$executeRaw\ntype T = Pick<Client, "$queryRaw">; const note = "uses $queryRaw";';
    assert.deepEqual(
        review({ [file]: code, "backend/src/other.ts": quiet }),
        [],
    );
});

test("ignores test files", () => {
    assert.deepEqual(
        review({
            [file]: code,
            "backend/src/services/__tests__/locks.test.ts": lock,
        }),
        [],
    );
});

test("rejects a call in an unlisted file, function or module scope", () => {
    const other = "backend/src/services/other.ts";
    for (const [path, text, owner] of [
        [other, code, "take"],
        [other, `const read = async (tx) => ${lock};`, "read"],
        [other, `class A { get(tx) { return ${lock}; } }`, "get"],
        [other, `export const rows = await ${lock};`, "(module)"],
    ]) {
        const [problem, ...rest] = review({ [file]: code, [path]: text });
        assert.match(problem, /^backend\/src\/services\/other\.ts:1 /);
        assert.ok(problem.includes(`${owner} has an unlisted $queryRaw`));
        assert.deepEqual(rest, []);
    }
});

test("counts a callback with the function around it and rejects one more call", () => {
    const nested = `function take(tx) { return run(() => ${lock}); }`;
    assert.deepEqual(review({ [file]: nested }), []);
    const twice = `function take(tx) { ${lock}; return ${lock}; }`;
    assert.equal(review({ [file]: twice }).length, 1);
});

test("rejects a list row that the code no longer needs", () => {
    assert.match(review({ [file]: "" })[0], /lists 1 more/);
    assert.match(review({})[0], /lists 1 more/);
});

test("finds computed access, destructuring and renamed methods", () => {
    for (const text of [
        "client['$executeRaw']`SQL`",
        'client["$queryRawUnsafe" as const](sql)',
        'client[typed ? "$queryRawTyped" : other](sql)',
        'const name = "$queryRaw"; client[name](sql)',
        "const { $queryRaw: q } = client",
        "const q = client.$queryRawTyped",
        "client.$queryRaw<Row[]>`SQL`",
        "(client as Client).$executeRaw(sql)",
    ]) {
        assert.equal(findRawSql(file, text).length, 1, text);
    }
});

test("rejects an unsafe call in a listed function, but not the vector index", () => {
    const unsafe = "function take(tx) { return tx.$queryRawUnsafe(sql); }";
    assert.match(review({ [file]: unsafe })[0], /take uses \$queryRawUnsafe/);
    const index = "backend/src/services/embeddingSpaceLifecycle.ts";
    assert.deepEqual(
        review(
            {
                [index]:
                    "function dropPartialAnnIndex() { return db.$executeRawUnsafe(sql); }",
            },
            { Locks: { [index]: { dropPartialAnnIndex: 1 } } },
        ),
        [],
    );
});

test("allows pg only in backup and restore", () => {
    const imports = [
        'import { Client } from "pg";',
        'const { Client } = require("pg");',
        'const pg = await import("pg");',
        'import pg = require("pg");',
        'const Client = require("pg/lib/client");',
        'const pg = module.require("pg" as const);',
        'export { Client } from "pg";',
    ];
    for (const text of imports) {
        const outside = review({ [file]: code, "backend/src/a.ts": text });
        assert.match(outside[0], /names pg outside backup/);
        assert.deepEqual(
            review({
                [file]: code,
                "backend/src/services/backup/a.ts": text,
            }),
            [],
        );
    }
});

test("rejects unknown entries, duplicates and invalid counts", () => {
    assert.throws(
        () => approvedSites({ Reports: { [file]: { take: 1 } } }, contract),
        /no raw SQL entry "Reports"/,
    );
    assert.throws(
        () => approvedSites({ ...list, Search: list.Locks }, contract),
        /Invalid raw SQL site/,
    );
    for (const calls of [0, -1, 1.5, "1", null]) {
        assert.throws(
            () =>
                approvedSites({ Locks: { [file]: { take: calls } } }, contract),
            /Invalid raw SQL site/,
        );
    }
});

test("refuses files that it cannot parse", () => {
    assert.throws(() => review({ [file]: "function {" }), /Cannot parse/);
});
