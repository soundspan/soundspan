import { readFileSync } from "node:fs";
import { backendScripts, currentSource } from "./function-files.mjs";
import { checkRawSql } from "./raw-sql.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

try {
    const { problems, scanned, sites } = checkRawSql(
        backendScripts(),
        currentSource,
        JSON.parse(read("./raw-sql-sites.json")),
        read("../../AGENTS.md"),
    );
    if (problems.length) {
        throw new Error(
            [
                "Use Prisma, or get approval for a raw SQL entry in AGENTS.md and list the call in scripts/ci/raw-sql-sites.json.",
                ...problems,
            ].join("\n"),
        );
    }
    console.log(
        `Raw SQL review checked ${scanned} scripts and ${sites} approved functions.`,
    );
} catch (error) {
    console.error(
        "Raw SQL review failed.",
        error instanceof Error ? error.message : "Invalid workspace input",
    );
    process.exitCode = 1;
}
