import { Prisma } from "@prisma/client";
import {
    prismaLogMessage,
    prismaErrorDiagnostics,
    hasErrorCode,
    isForeignKeyViolationOn,
    isPostgresQueryCanceled,
} from "../prismaErrors";

const AUDIOBOOK_PROGRESS_FK = "AudiobookProgress_audiobookshelfId_fkey";

describe("PostgreSQL query cancellation", () => {
    it.each([
        { code: "57014" },
        { code: "P2010", meta: { code: "57014" } },
        { meta: { driverAdapterError: { cause: { code: "57014" } } } },
    ])("accepts the driver or Prisma cancellation envelope", (error) => {
        expect(isPostgresQueryCanceled(error)).toBe(true);
    });
    it.each([
        null,
        "57014",
        new Error("SQLSTATE 57014"),
        { code: 57014 },
        { code: "P2010", meta: { code: "57P01" } },
        { meta: { driverAdapterError: { cause: { code: 57014 } } } },
        { meta: { driverAdapterError: { cause: null } } },
        { cause: { code: "57014" } },
    ])(
        "leaves unrelated codes and malformed metadata to the caller",
        (error) => {
            expect(isPostgresQueryCanceled(error)).toBe(false);
        },
    );
});

describe("prisma error helpers", () => {
    it("matches a Prisma error code without assuming an Error instance", () => {
        expect(hasErrorCode({ code: "P2003" }, "P2003")).toBe(true);
        expect(hasErrorCode({ code: "P2002" }, "P2003")).toBe(false);
        expect(hasErrorCode(null, "P2003")).toBe(false);
        expect(hasErrorCode("P2003", "P2003")).toBe(false);
    });

    it("matches P2003 constraint and field metadata", () => {
        expect(
            isForeignKeyViolationOn(
                {
                    code: "P2003",
                    meta: { constraint: AUDIOBOOK_PROGRESS_FK },
                },
                AUDIOBOOK_PROGRESS_FK,
            ),
        ).toBe(true);
        expect(
            isForeignKeyViolationOn(
                {
                    code: "P2003",
                    meta: { constraint: { fields: ["audiobookshelfId"] } },
                },
                AUDIOBOOK_PROGRESS_FK,
            ),
        ).toBe(true);
        expect(
            isForeignKeyViolationOn(
                {
                    code: "P2003",
                    meta: { field_name: `${AUDIOBOOK_PROGRESS_FK} (index)` },
                },
                AUDIOBOOK_PROGRESS_FK,
            ),
        ).toBe(true);
    });

    it("matches the adapter-pg constraint index metadata", () => {
        expect(
            isForeignKeyViolationOn(
                {
                    code: "P2003",
                    meta: { constraint: { index: AUDIOBOOK_PROGRESS_FK } },
                },
                AUDIOBOOK_PROGRESS_FK,
            ),
        ).toBe(true);
        expect(
            isForeignKeyViolationOn(
                {
                    code: "P2003",
                    meta: {
                        constraint: {
                            index: "AudiobookProgress_userId_fkey",
                        },
                    },
                },
                AUDIOBOOK_PROGRESS_FK,
            ),
        ).toBe(false);
    });

    it("matches the nested adapter-pg constraint metadata", () => {
        const error = {
            code: "P2003",
            meta: {
                modelName: "AudiobookProgress",
                driverAdapterError: {
                    name: "DriverAdapterError",
                    cause: {
                        originalCode: "23503",
                        originalMessage:
                            'insert or update on table "AudiobookProgress" violates foreign key constraint "AudiobookProgress_audiobookshelfId_fkey"',
                        kind: "ForeignKeyConstraintViolation",
                        constraint: {
                            index: "AudiobookProgress_audiobookshelfId_fkey",
                        },
                    },
                },
            },
        };

        expect(isForeignKeyViolationOn(error, AUDIOBOOK_PROGRESS_FK)).toBe(
            true,
        );
        expect(
            isForeignKeyViolationOn(error, "AudiobookProgress_userId_fkey"),
        ).toBe(false);
    });

    it("rejects non-P2003 and differently identified constraints", () => {
        expect(
            isForeignKeyViolationOn(
                {
                    code: "P2002",
                    meta: { constraint: AUDIOBOOK_PROGRESS_FK },
                },
                AUDIOBOOK_PROGRESS_FK,
            ),
        ).toBe(false);
        expect(
            isForeignKeyViolationOn(
                {
                    code: "P2003",
                    meta: { constraint: "AudiobookProgress_userId_fkey" },
                },
                AUDIOBOOK_PROGRESS_FK,
            ),
        ).toBe(false);
    });

    it("rejects P2003 when metadata does not identify a constraint", () => {
        expect(
            isForeignKeyViolationOn({ code: "P2003" }, AUDIOBOOK_PROGRESS_FK),
        ).toBe(false);
        expect(
            isForeignKeyViolationOn(
                { code: "P2003", meta: { modelName: "AudiobookProgress" } },
                AUDIOBOOK_PROGRESS_FK,
            ),
        ).toBe(false);
    });
});

it("limits database reasons, frames and allowed metadata", () => {
    const name = "PrismaClientKnownRequestError";
    const frame = "    at run (db.ts:1:1)";
    expect(
        prismaErrorDiagnostics({
            name,
            message: "x".repeat(501),
            stack: ["private", ...Array(16).fill(frame)].join("\n"),
            meta: {
                target: ["email"],
                modelName: "y".repeat(201),
                cause: 42,
                query: "private",
            },
        }),
    ).toEqual({
        name,
        message: "x".repeat(500),
        stack: Array(15).fill(frame).join("\n"),
        meta: { target: ["email"], modelName: "y".repeat(200) },
    });
    expect(prismaErrorDiagnostics(new Error())).toBeNull();
});

it("keeps the reason after a source location and a multiline argument dump", () => {
    const message =
        "Invalid `prisma.user.create()` invocation in\n/app/db.ts:10:2\n\n→ 10 prisma.user.create({\n data: {token:'private-value'}\n})\n\nDatabase unavailable";
    const result = prismaErrorDiagnostics({
        name: "PrismaClientValidationError",
        message,
    });
    expect(result?.message).toBe("Database unavailable");
    expect(JSON.stringify(result)).not.toContain("private-");
});

it("omits URLs and credential assignments outside invocation blocks", () => {
    const result = prismaErrorDiagnostics({
        name: "PrismaClientInitializationError",
        message:
            "Database unavailable at postgresql://user:private-password@db/app?token=private-query",
        meta: { cause: "Authorization: Bearer private-token" },
    });
    expect(result?.message).toContain("Database unavailable");
    expect(JSON.stringify(result)).not.toContain("private-");
});

it.each([
    ["Can't parse 'private-value'", "private-value"],
    [
        'Invalid input value: invalid input syntax for type integer: "SECRETSTR"',
        "SECRETSTR",
    ],
    [
        'Database error. Code: `22P02`. Message: `invalid input syntax for type uuid: "alice@example.com"`',
        "alice@example.com",
    ],
    [
        "Inconsistent column data: Could not parse 'alice@example.com' as UUID",
        "alice@example.com",
    ],
    [
        'Value out of range for the type: value "99999999999" is out of range for type integer',
        "99999999999",
    ],
])("masks rejected input in %s", (input, value) => {
    const result = prismaLogMessage(input);
    expect(prismaLogMessage(result)).toBe(result);
    expect(result).not.toContain(value);
    expect(result).toBe(input.replace(value, "[value]"));
});

it("drops development source frames while keeping identifiers", () => {
    expect(
        prismaLogMessage(
            "Invalid `p.user.findFirst()` invocation in\n/app/db.ts:8:1\n\n  7 const privateInput = true\n→ 8 const user = await p.user.findFirst(\nMissing field `email`",
        ),
    ).toBe("Missing field `email`");
});

it.each([
    'Invalid input value: invalid input syntax for type integer: "a"SECRET_A"',
    'Invalid input value: invalid input syntax for type uuid: "x" SECRET_B "y"',
    'Invalid input value: invalid input syntax for type uuid: "x\\"',
    'Invalid input value: invalid input syntax for type uuid: "abc\\" SECRET_C"',
    "Inconsistent column data: Could not parse 'a'SECRET_D' as UUID",
    'Database error. Code: `22P02`. Message: `invalid input syntax for type uuid: "ab`c SECRET_E"`',
    String.raw`Invalid input value: invalid input syntax for type json: "{\"k\":\"SECRET_F\"}"`,
    'Invalid input value: invalid input syntax for type uuid: "SECRET\nG"',
    'unterminated: invalid input syntax for type integer: "SECRET unterminated',
    "unterminated single: Could not parse 'SECRET2 as UUID",
    "\nInvalid `prisma.user.findFirst()` invocation:\n\n\nInconsistent column data: Could not parse '}SECRET_H' as UUID",
    "\nInvalid `prisma.user.findFirst()` invocation:\n\n{\n  where: { id: \"x\" }\n}\n\nInconsistent column data: Could not parse 'a}SECRET_I' as UUID",
    '\nInvalid `prisma.$queryRaw()` invocation:\n\n\nRaw query failed. Code: `22P02`. Message: `ERROR: invalid input syntax for type integer: "}SECRET_J"`',
])("masks malformed database values %#", (input) => {
    const result = prismaLogMessage(input);
    expect(result).not.toMatch(/SECRET|x\\/);
    expect(result).toContain("[value]");
});

it("masks scalar and array metadata before logging", () => {
    expect(
        prismaErrorDiagnostics({
            name: "PrismaClientKnownRequestError",
            meta: { cause: 'bad "a"SECRET"', target: ["'a'SECRET'"] },
        })?.meta,
    ).toEqual({ cause: 'bad "[value]"', target: ["'[value]'"] });
});

it.each([
    "Can't reach database server at db.internal:5432",
    "2 rows expected, got 0",
])("preserves %s", (input) => {
    expect(prismaLogMessage(input)).toBe(input);
});

it("preserves a numbered reason after a development frame", () => {
    expect(
        prismaLogMessage(
            "Invalid `p.user.findFirst()` invocation in\n/app/db.ts:8:1\n\n  7 const privateInput = true\n→ 8 const user = await p.user.findFirst(\n\n2 rows expected, got 0",
        ),
    ).toBe("2 rows expected, got 0");
});

it.each(["a.", "a-", '"\\', "'\\", "://"])(
    "bounds redaction time for %s",
    (pattern) => {
        const size = 64 * 1024;
        const input = pattern
            .repeat(Math.ceil(size / pattern.length))
            .slice(0, size);
        const start = performance.now();
        prismaLogMessage(input);
        expect(performance.now() - start).toBeLessThan(50);
    },
);

it("keeps a numbered reason immediately after the highlighted line", () => {
    expect(
        prismaLogMessage(
            "Invalid `p.user.findFirst()` invocation in\n/app/db.ts:8:1\n\n  7 const privateInput = true\n→ 8 const user = await p.user.findFirst(\n2 rows expected, got 0",
        ),
    ).toBe("2 rows expected, got 0");
});

it.each(['"', "'"])("masks a multiline value delimited by %s", (quote) => {
    const input = `invalid input syntax for type uuid: ${quote}SECRET\nG_TAIL${quote}`;
    const result = prismaLogMessage(input);
    expect(result).not.toContain("G_TAIL");
    expect(result).toBe(
        `invalid input syntax for type uuid: ${quote}[value]${quote}`,
    );
});

it.each([
    ['"first\n"SECRET"', '"[value]"'],
    ['"first\nSECRET"', '"[value]"'],
    ['"a\nb"c"d" tail', '"[value]" tail'],
    [`'first\n"inner" 'SECRET' tail`, "'[value]' tail"],
    ['"first\nmiddle\nlast" tail', '"[value]" tail'],
])(
    "masks through the last matching continuation quote %#",
    (input, expected) => {
        const prefix = "invalid input syntax for type uuid: ";
        expect(prismaLogMessage(prefix + input)).toBe(prefix + expected);
    },
);

it.each([
    ['"a\n"SECRET\n"SECRET2"', '"[value]"'],
    ['"a\n"SECRET\n"SECRET2" tail "x"', '"[value]"'],
    [`"a\n"SECRET\n"SECRET2" tail 'x'`, `"[value]" tail '[value]'`],
    [`"a\nx" 'b" c 'after`, `"[value]"after`],
    [`'first\n"inner" 'SECRET\n"more" end' tail`, "'[value]' tail"],
    ['"first\nA"SECRET' + "y".repeat(4000) + '"', '"[value]"'],
    ['"a\n"SECRET" tail '.padEnd(3997, "y"), '"[value]"'],
    [
        'invalid input syntax for type uuid: "x"\nDetail: "y"',
        'invalid input syntax for type uuid: "[value]"',
    ],
])("masks quoted values across the capped message %#", (input, expected) => {
    expect(prismaLogMessage("bad " + input)).toBe("bad " + expected);
});

it("masks an unterminated value through the last line", () => {
    expect(prismaLogMessage('bad "SECRET\nG_TAIL\nmore')).toBe('bad "[value]"');
});

it("keeps ordinary text after a complete quoted line", () => {
    expect(prismaLogMessage('bad "SECRET"\nTry again')).toBe(
        'bad "[value]" Try again',
    );
});

it("ignores an English apostrophe inside a continued single-quoted value", () => {
    expect(prismaLogMessage("bad 'first\ncan't G_TAIL' here")).toBe(
        "bad '[value]' here",
    );
});

it("preserves known request diagnostics on a second pass", () => {
    const error = new Prisma.PrismaClientKnownRequestError("busy", {
        code: "P2037",
        clientVersion: "test",
    });
    const diagnostic = prismaErrorDiagnostics(error);
    expect(diagnostic?.stack).toContain("prismaErrors.test.ts:");
    expect(prismaErrorDiagnostics(diagnostic)).toEqual(diagnostic);
});

it.each([
    [
        'invalid input syntax for type uuid: "first"embedded\nSECRET"',
        'invalid input syntax for type uuid: "[value]"',
    ],
    ['bad "a"SECRET\nb"', 'bad "[value]"'],
    ['enum "Role": "SECRET\nx" tail', 'enum "[value]" tail'],
    ['bad "A"SECRET' + "y".repeat(4000) + '"', 'bad "[value]"'],
    [`bad "a 'b" c' tail`, 'bad "[value]" tail'],
    [`bad 'x "y" z' tail`, "bad '[value]' tail"],
    [`bad "x" mid 'y' tail`, `bad "[value]" mid '[value]' tail`],
    ["Database unavailable\nTry again", "Database unavailable Try again"],
    [
        "Can't reach database server at host",
        "Can't reach database server at host",
    ],
])("masks whole-message quote spans %#", (input, expected) => {
    expect(prismaLogMessage(input)).toBe(expected);
});
