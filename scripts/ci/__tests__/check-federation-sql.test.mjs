import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFederationSql } from "../federation-sql.mjs";

const writer = "backend/src/workers/processors/federationSyncPersistence.ts";
const other = "backend/src/services/federationCatalog.ts";
const query = "transaction.$queryRaw<unknown>`SELECT ${payload}`";

function page(name, body = "return " + query) {
    return (
        "export async function upsertFederation" +
        name +
        "Page(transaction) {" +
        body +
        "}"
    );
}

function run(artist = page("Artist"), extra = "", file = other) {
    const files = new Map([
        [writer, [artist, page("Album"), page("Track")].join("\n")],
        [file, extra],
    ]);
    return checkFederationSql(files.keys(), (file) => files.get(file));
}

test("accepts three direct tags, ignores type names and comments", () => {
    const comments =
        '// transaction.$executeRaw\ntype T = Pick<Client, "$queryRaw">;';
    assert.equal(run(undefined, comments), 2);
});

test("accepts non-SQL payload fields and plain text", () => {
    assert.equal(
        run(
            undefined,
            'const note = "$queryRaw"; const { raw } = event; read(event.raw);',
        ),
        2,
    );
});

test("leaves independent database rules and test doubles alone", () => {
    const mock = "client.$queryRaw('fixture')";
    for (const file of [
        "backend/src/services/search.ts",
        "backend/src/services/__tests__/federation.test.ts",
        "backend/src/routes/federation/handler.test.ts",
    ]) {
        assert.equal(run(undefined, mock, file), 1);
    }
});

test("rejects missing, duplicate and nested calls in the writer", () => {
    assert.throws(() => run(""), /Missing.*Artist/);
    assert.throws(() => run(page("Artist", query + ";" + query)), /Unexpected/);
    assert.throws(
        () => run(page("Artist", "const f = () => " + query)),
        /Unexpected/,
    );
    assert.throws(() => run(page("Artist") + page("Podcast")), /Unexpected/);
});

test("rejects direct calls, computed access, aliases and unbound fragments", () => {
    const substitutions = [
        "transaction.$queryRaw(sql)",
        "const { raw: unbound } = Prisma",
        "const { raw } = Prisma",
        "transaction.$queryRawUnsafe(sql)",
        "transaction.$executeRaw`SQL`",
        "transaction['$queryRaw']`SQL`",
        "const q = transaction.$queryRaw",
        "const { $queryRaw: q } = transaction",
        "transaction.$queryRaw`SQL ${Prisma.raw(value)}`",
        "transaction.$queryRaw`SQL ${Prisma['raw'](value)}`",
    ];
    for (const body of substitutions) {
        assert.throws(() => run(page("Artist", body)), /Unexpected/);
    }
});

test("recognizes a direct fragment through common Prisma imports", () => {
    const cases = [
        "import {Prisma as Db} from '@prisma/client'; Db.raw(value)",
        "import * as ORM from '@prisma/client'; ORM.Prisma.raw(value)",
        "import * as ORM from '@prisma/client'; ORM['Prisma'].raw(value)",
        "(Prisma).raw(value)",
        "(Prisma satisfies typeof Prisma).raw(value)",
        "(<typeof Prisma>Prisma).raw(value)",
        "const {raw} = (Prisma)",
    ];
    for (const code of cases)
        assert.throws(() => run(undefined, code), /Unexpected/);
});

test("ignores type-only declarations", () => {
    const types =
        "interface Client { $queryRaw(): Promise<unknown> }; type Tag = typeof prisma.$queryRaw;";
    assert.equal(run(undefined, types), 2);
});

test("requires the writer transaction as the template receiver", () => {
    assert.throws(
        () => run(page("Artist", query.replace("transaction", "prisma"))),
        /Unexpected/,
    );
});

test("rejects statement access moved to other federation modules", () => {
    assert.throws(
        () => run(undefined, "const q = transaction.$queryRaw<Row[]>; q(sql)"),
        /Unexpected/,
    );
    for (const file of [
        other,
        "backend/src/services/federation/artist.ts",
        "backend/src/routes/federatedCatalog.js",
    ]) {
        assert.throws(() => run(undefined, page("Artist"), file), /Unexpected/);
    }
});

test("fails on invalid syntax and excessive input", () => {
    assert.throws(() => run(undefined, "const ="), /Cannot parse/);
    assert.throws(
        () => checkFederationSql(Array(4097).fill(other), () => ""),
        /Too many/,
    );
});
