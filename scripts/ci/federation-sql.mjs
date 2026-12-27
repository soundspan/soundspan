import { ts, parseScript } from "./typescript-source.mjs";

const writer = "backend/src/workers/processors/federationSyncPersistence.ts";
const maxFiles = 4096;
const maxNodes = 500_000;

function inScope(file) {
    return (
        /federat/i.test(file) &&
        !/(?:^|\/)__tests__\/|\.(?:test|spec)\./i.test(file)
    );
}

function prismaBindings(source) {
    const names = new Set(["Prisma"]);
    for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement)) continue;
        const imports = statement.importClause?.namedBindings;
        if (!imports || !ts.isNamedImports(imports)) continue;
        for (const entry of imports.elements) {
            if (entry.propertyName?.text === "Prisma")
                names.add(entry.name.text);
        }
    }
    return names;
}

function prismaReceiver(target, names) {
    if (!target) return false;
    for (let depth = 0; depth < 32; depth++) {
        if (ts.isIdentifier(target)) return names.has(target.text);
        if (ts.isPropertyAccessExpression(target))
            return target.name.text === "Prisma";
        if (ts.isElementAccessExpression(target))
            return target.argumentExpression?.text === "Prisma";
        if (
            !ts.isParenthesizedExpression(target) &&
            !ts.isAssertionExpression(target) &&
            !ts.isSatisfiesExpression(target) &&
            !ts.isNonNullExpression(target)
        )
            return false;
        target = target.expression;
    }
    throw new Error("Excessive nesting in federation SQL receiver");
}

function isAccess(parent) {
    return (
        ts.isPropertyAccessExpression(parent) ||
        ts.isElementAccessExpression(parent) ||
        ts.isBindingElement(parent)
    );
}

/** Step over casts and parentheses, as in `client["name" as const]`. */
function usedBy(node) {
    let parent = node.parent;
    for (let depth = 0; depth < 32; depth++) {
        if (
            !ts.isParenthesizedExpression(parent) &&
            !ts.isAssertionExpression(parent) &&
            !ts.isSatisfiesExpression(parent) &&
            !ts.isNonNullExpression(parent)
        )
            return parent;
        parent = parent.parent;
    }
    throw new Error("Excessive nesting around a raw SQL name");
}

/** Return the raw SQL method that a syntax node names, or null. */
export function rawSqlMethod(node) {
    const named =
        ts.isIdentifier(node) ||
        (ts.isStringLiteralLike(node) && isAccess(usedBy(node)));
    if (!named) return null;
    return /^\$(?:query|execute)Raw(?:Unsafe|Typed)?$/.test(node.text)
        ? node.text
        : null;
}

/** Tell type syntax, which only names a method, from code that can call it. */
export function isTypeSyntax(node) {
    // TypeScript also classifies a runtime instantiation like fn<T> as a type node.
    return (
        ts.isInterfaceDeclaration(node) ||
        (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node))
    );
}

function sqlReference(node, names) {
    const parent = node.parent;
    if (!ts.isIdentifier(node) && !ts.isStringLiteralLike(node)) return false;
    if (node.text === "raw" && isAccess(parent)) {
        const target = ts.isBindingElement(parent)
            ? parent.parent.parent.initializer
            : parent.expression;
        return prismaReceiver(target, names);
    }
    return rawSqlMethod(node) !== null;
}

function directWriter(node, owner) {
    const access = node.parent;
    return (
        node.text === "$queryRaw" &&
        ts.isPropertyAccessExpression(access) &&
        access.name === node &&
        ts.isTaggedTemplateExpression(access.parent) &&
        access.parent.tag === access &&
        ts.isFunctionDeclaration(owner) &&
        ts.isSourceFile(owner.parent) &&
        ts.isIdentifier(access.expression) &&
        owner.parameters[0]?.name.text === access.expression.text &&
        owner.name?.text
    );
}

function checkFile(file, text, expected) {
    const source = parseScript(file, text);
    const names = prismaBindings(source);
    const pending = [{ node: source, owner: source }];
    for (let count = 0; pending.length && count < maxNodes; count++) {
        let { node, owner } = pending.pop();
        if (isTypeSyntax(node)) continue;
        if (ts.isFunctionLike(node)) owner = node;
        if (sqlReference(node, names)) {
            const name = directWriter(node, owner);
            if (file !== writer || !name || !expected.delete(name)) {
                const line =
                    source.getLineAndCharacterOfPosition(node.getStart(source))
                        .line + 1;
                throw new Error(
                    `Unexpected raw SQL reference in ${file}:${line}. See AGENTS.md.`,
                );
            }
        }
        ts.forEachChild(node, (child) => {
            pending.push({ node: child, owner });
        });
    }
    if (pending.length)
        throw new Error("Federation SQL review exceeded its syntax node limit");
}

/** Require one direct Prisma template tag in each approved federation page writer. */
export function checkFederationSql(files, read) {
    const expected = new Set([
        "upsertFederationArtistPage",
        "upsertFederationAlbumPage",
        "upsertFederationTrackPage",
    ]);
    let scanned = 0;
    let count = 0;
    for (const file of files) {
        if (++count > maxFiles)
            throw new Error(
                "Too many backend scripts for federation SQL review",
            );
        if (!inScope(file)) continue;
        checkFile(file, read(file), expected);
        scanned++;
    }
    if (expected.size)
        throw new Error(
            "Missing approved federation SQL tag in " +
                [...expected].join(", "),
        );
    return scanned;
}
