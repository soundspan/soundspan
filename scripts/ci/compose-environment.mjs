/**
 * Reads which environment variables a Compose file hands to each service.
 *
 * This covers the block style that the repository's Compose files use, without a
 * YAML dependency: the CI gates run before any package install.
 */

const NAME = "[A-Za-z_][A-Za-z0-9_]*";
const MAPPING_ENTRY = new RegExp(`^["']?(${NAME})["']?\\s*:(?:\\s+(.*))?$`);
const LIST_ENTRY = new RegExp(`^-\\s+(["']?)(${NAME})(?:(=.*)|\\1)$`);
const INTERPOLATION = new RegExp(`\\$(?:\\$|\\{(${NAME})|(${NAME}))`, "g");
const YAML_NULLS = new Set([undefined, "", "~", "null", "Null", "NULL"]);

// A quoted scalar or a comment. Both start only at the line start or after a
// character that can precede a scalar, so the quote in "don't" opens nothing.
const QUOTED_OR_COMMENT =
    /(?<=^|[\s[{,:-])(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*')|(?<=^|\s)#.*$/g;

function stripComment(line) {
    return line.replace(QUOTED_OR_COMMENT, (match) =>
        match.startsWith("#") ? "" : match,
    );
}

function contentLines(source) {
    return source
        .split(/\r?\n/)
        .map((line) => stripComment(line).trimEnd())
        .filter((line) => line.trim() !== "")
        .map((line) => ({
            indent: line.length - line.trimStart().length,
            text: line.trim(),
        }));
}

function interpolatedNames(text) {
    return [...text.matchAll(INTERPOLATION)]
        .map((match) => match[1] ?? match[2])
        .filter((name) => name !== undefined);
}

/** One entry of an environment or args block, or null for any other line. */
function parseEntry(text) {
    const list = text.match(LIST_ENTRY);
    if (list)
        return { name: list[2], isNull: list[3] === undefined, value: list[3] };
    const mapping = text.match(MAPPING_ENTRY);
    if (mapping)
        return {
            name: mapping[1],
            isNull: YAML_NULLS.has(mapping[2]),
            value: mapping[2],
        };
    return null;
}

/** Remove the parents that a line at this indentation has left. */
function leaveBlocks(parents, { indent, text }) {
    while (parents.length > 0) {
        const parent = parents.at(-1);
        // YAML lets a list start at the indentation of its parent key.
        const isListOfParent = indent === parent.indent && text.startsWith("-");
        if (indent > parent.indent || isListOfParent) return;
        parents.pop();
    }
}

/** Name the block of a service that these parents open, or null for others. */
function serviceBlock(parents) {
    const [root, , ...inner] = parents.map(({ key }) => key);
    if (root !== "services") return null;
    const block = inner.join(".");
    if (block === "environment") return "environment";
    return block === "build.args" ? "args" : null;
}

/** Entries share one indentation. Deeper lines are part of a longer value. */
function isDirectEntry(parent, indent) {
    parent.entryIndent ??= indent;
    return parent.entryIndent === indent;
}

/**
 * Parse a Compose file.
 *
 * `services` maps each service to its `environment` and its build arguments,
 * `args`. Both map a name to the host variables that can set it. The list is
 * empty when the file fixes the value. `hostNames` holds every name that the file takes from
 * the host, by interpolation or by a null-form entry. Comments count for neither.
 */
export function parseComposeEnvironment(source) {
    const services = new Map();
    const hostNames = new Set();
    const parents = [];
    for (const line of contentLines(source)) {
        leaveBlocks(parents, line);
        for (const name of interpolatedNames(line.text)) hostNames.add(name);

        const block = serviceBlock(parents);
        if (block !== null) {
            if (!isDirectEntry(parents.at(-1), line.indent)) continue;
            const entry = parseEntry(line.text);
            if (entry === null) continue;
            const sources = entry.isNull
                ? [entry.name]
                : interpolatedNames(entry.value);
            services.get(parents[1].key)[block].set(entry.name, sources);
            if (entry.isNull) hostNames.add(entry.name);
            continue;
        }
        const key = line.text.match(/^["']?([\w.-]+)["']?:/)?.[1];
        if (key === undefined) continue;
        if (parents.length === 1 && parents[0].key === "services")
            services.set(key, { args: new Map(), environment: new Map() });
        parents.push({ indent: line.indent, key });
    }
    return { hostNames, services };
}
