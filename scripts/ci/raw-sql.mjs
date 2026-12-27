import { isTypeSyntax, rawSqlMethod } from "./federation-sql.mjs";
import { testSource } from "./function-files.mjs";
import { ts, parseScript } from "./typescript-source.mjs";

const maxFiles = 4096;
const maxNodes = 500_000;
const backupFolder = "backend/src/services/backup/";
/** Index statements that PostgreSQL cannot parameterize. */
const unsafeSites = new Set([
    "backend/src/services/embeddingSpaceLifecycle.ts createPartialAnnIndex",
    "backend/src/services/embeddingSpaceLifecycle.ts dropPartialAnnIndex",
]);

function functionName(node) {
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node))
        return node.name?.text;
    const assigned =
        (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
        ts.isVariableDeclaration(node.parent) &&
        ts.isIdentifier(node.parent.name);
    return assigned ? node.parent.name.text : undefined;
}

function moduleName(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
        return node.moduleSpecifier?.text;
    if (ts.isExternalModuleReference(node)) return node.expression.text;
    const loads =
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            node.expression.getText() === "require");
    return loads ? node.arguments[0]?.text : undefined;
}

function lineOf(source, node) {
    return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

/**
 * Find each raw SQL reference with the named function around it. A string that
 * is exactly a method name counts too, because code can call through it.
 */
export function findRawSql(file, text) {
    const source = parseScript(file, text);
    const found = [];
    const pending = [{ node: source, owner: "(module)" }];
    for (let count = 0; pending.length && count < maxNodes; count++) {
        const { node, owner: outer } = pending.pop();
        if (isTypeSyntax(node)) continue;
        const owner = functionName(node) ?? outer;
        const loadsPg = /^pg(?:\/|$)/.test(moduleName(node) ?? "");
        const method = loadsPg ? "pg" : rawSqlMethod(node);
        if (method) found.push({ owner, method, line: lineOf(source, node) });
        ts.forEachChild(node, (child) => {
            pending.push({ node: child, owner });
        });
    }
    if (pending.length)
        throw new Error("Raw SQL review exceeded its syntax node limit");
    return found;
}

/** Index the approved call counts by file and function. */
export function approvedSites(list, contract) {
    const sites = new Map();
    for (const [rule, files] of Object.entries(list)) {
        if (!contract.includes(`    - **${rule}** — `))
            throw new Error(`AGENTS.md has no raw SQL entry "${rule}"`);
        for (const [file, functions] of Object.entries(files)) {
            for (const [name, calls] of Object.entries(functions)) {
                const site = `${file} ${name}`;
                if (sites.has(site) || !Number.isInteger(calls) || calls < 1)
                    throw new Error(`Invalid raw SQL site: ${site}`);
                sites.set(site, calls);
            }
        }
    }
    return sites;
}

function reviewFile(file, text, open) {
    const problems = [];
    for (const { owner, method, line } of findRawSql(file, text)) {
        const at = `${file}:${line}`;
        if (method === "pg") {
            if (!file.startsWith(backupFolder))
                problems.push(`${at} imports pg outside backup and restore`);
            continue;
        }
        const site = `${file} ${owner}`;
        const left = open.get(site) ?? 0;
        if (method.endsWith("Unsafe") && !unsafeSites.has(site))
            problems.push(`${at} ${owner} uses ${method}`);
        else if (left === 0)
            problems.push(`${at} ${owner} has an unlisted ${method}`);
        open.set(site, Math.max(0, left - 1));
    }
    return problems;
}

/** Compare production raw SQL with the approved list. Report every difference. */
export function checkRawSql(files, read, list, contract) {
    const sites = approvedSites(list, contract);
    const open = new Map(sites);
    const production = [...files].filter((file) => !testSource(file));
    if (production.length > maxFiles)
        throw new Error("Too many backend scripts for raw SQL review");
    const problems = production.flatMap((file) =>
        reviewFile(file, read(file), open),
    );
    for (const [site, left] of open) {
        if (left > 0 && sites.has(site))
            problems.push(`${site} lists ${left} more than the code has`);
    }
    return { problems, scanned: production.length, sites: sites.size };
}
