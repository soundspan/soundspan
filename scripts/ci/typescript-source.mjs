import { createRequire } from "node:module";

// Use the compiler installed from the backend lockfile. The root has no install.
const requireBackend = createRequire(
    new URL("../../backend/package.json", import.meta.url),
);
/** TypeScript compiler shared by source checks. */
export const ts = requireBackend("typescript");

/** Parse without evaluating application code. Refuse partial syntax trees. */
export function parseScript(file, text) {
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
    return source;
}
