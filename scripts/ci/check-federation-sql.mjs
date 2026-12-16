import { backendScripts, currentSource } from "./function-files.mjs";
import { checkFederationSql } from "./federation-sql.mjs";

try {
    const scanned = checkFederationSql(backendScripts(), currentSource);
    console.log(
        `Federation SQL review checked ${scanned} scripts and three page writers.`,
    );
} catch (error) {
    console.error(
        "Federation SQL review failed.",
        error instanceof Error && error.constructor === Error
            ? error.message
            : "Invalid workspace input",
    );
    process.exitCode = 1;
}
