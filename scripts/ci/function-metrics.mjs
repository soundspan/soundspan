import { createHash } from "node:crypto";
import { createRequire } from "node:module";

// Use the compiler installed from the backend lockfile. The root has no install.
const requireBackend = createRequire(
    new URL("../../backend/package.json", import.meta.url),
);
const ts = requireBackend("typescript");
const maxNodes = 500_000;

function identifier(name) {
    return name && (ts.isIdentifier(name) || ts.isPrivateIdentifier(name))
        ? name.text
        : undefined;
}

function binding(node) {
    if (ts.isConstructorDeclaration(node)) return "constructor";
    const name = identifier(node.name);
    if (ts.isGetAccessorDeclaration(node)) return "get " + (name ?? "property");
    if (ts.isSetAccessorDeclaration(node)) return "set " + (name ?? "property");
    if (name) return name;
    const parent = node.parent;
    if (ts.isCallExpression(parent)) {
        const callee = parent.expression;
        return (
            (identifier(callee) ?? identifier(callee.name) ?? "inline") +
            " callback"
        );
    }
    if (ts.isJsxExpression(parent))
        return identifier(parent.parent.name) ?? "JSX callback";
    return identifier(parent.name) ?? "anonymous";
}

function statementCost(node) {
    if (ts.isVariableDeclaration(node)) return 1;
    if (!ts.isStatement(node) || ts.isBlock(node) || ts.isEmptyStatement(node))
        return 0;
    if (
        ts.isVariableStatement(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isInterfaceDeclaration(node)
    )
        return 0;
    if (ts.isFunctionDeclaration(node) && !node.body) return 0;
    return 1;
}

function describe(source, node, scope) {
    const first = node.getStart(source);
    const line = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;
    return {
        name: scope + binding(node),
        start: line(first),
        end: line(node.end - 1),
        logical: ts.isBlock(node.body) ? 0 : 1,
        digest: createHash("sha256")
            .update(source.text.slice(first, node.end))
            .digest("hex"),
    };
}

function collect(source) {
    const pending = [{ node: source, owner: null, scope: "" }];
    const rows = [];
    for (let visits = 0; pending.length && visits < maxNodes; visits++) {
        let { node, owner, scope } = pending.pop();
        if (owner) owner.logical += statementCost(node);
        if (ts.isFunctionLike(node) && node.body) {
            owner = describe(source, node, scope);
            rows.push(owner);
            scope = owner.name + ".";
        } else if (ts.isClassLike(node) || ts.isObjectLiteralExpression(node)) {
            const name = identifier(node.name) ?? identifier(node.parent.name);
            if (name) scope += name + ".";
        }
        const children = [];
        ts.forEachChild(node, (child) => {
            children.push({ node: child, owner, scope });
        });
        for (let i = children.length - 1; i >= 0; i--)
            pending.push(children[i]);
    }
    if (pending.length)
        throw new Error("Function scan exceeded its syntax node limit");
    return rows;
}

/** Measure implementations without evaluating source. Reject partial syntax trees. */
export function measureScript(file, text) {
    const source = ts.createSourceFile(
        file,
        text.replaceAll("\r\n", "\n"),
        ts.ScriptTarget.Latest,
        true,
    );
    if (source.parseDiagnostics.length) {
        const first = source.parseDiagnostics[0];
        const line =
            source.getLineAndCharacterOfPosition(first.start ?? 0).line + 1;
        throw new Error(`Cannot parse ${file}:${line} (TS${first.code})`);
    }
    return collect(source);
}
