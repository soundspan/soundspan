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
const VARIABLE_BLOCKS = new Set(["environment", "args"]);

/** Drop a YAML comment: a "#" at the line start or after a space, unquoted. */
function stripComment(line) {
    let quote = null;
    for (let index = 0; index < line.length; index += 1) {
        const character = line[index];
        if (quote !== null) {
            if (character === quote) quote = null;
        } else if (character === '"' || character === "'") {
            quote = character;
        } else if (
            character === "#" &&
            (index === 0 || /\s/.test(line[index - 1]))
        ) {
            return line.slice(0, index);
        }
    }
    return line;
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
    if (list) return { name: list[2], isNull: list[3] === undefined };
    const mapping = text.match(MAPPING_ENTRY);
    if (mapping)
        return { name: mapping[1], isNull: YAML_NULLS.has(mapping[2]) };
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

/**
 * Parse a Compose file.
 *
 * `services` maps each service to the names in its `environment` and in its
 * build arguments, `args`. `hostNames` holds every name that the file takes from
 * the host, by interpolation or by a null-form entry. Comments count for neither.
 */
export function parseComposeEnvironment(source) {
    const services = new Map();
    const hostNames = new Set();
    const parents = [];
    for (const line of contentLines(source)) {
        leaveBlocks(parents, line);
        for (const name of interpolatedNames(line.text)) hostNames.add(name);

        const inServices = parents[0]?.key === "services";
        const entry = VARIABLE_BLOCKS.has(parents.at(-1)?.key)
            ? parseEntry(line.text)
            : null;
        if (inServices && entry) {
            services.get(parents[1].key)[parents.at(-1).key].add(entry.name);
            if (entry.isNull) hostNames.add(entry.name);
            continue;
        }
        const key = line.text.match(/^["']?([\w.-]+)["']?:/)?.[1];
        if (key === undefined) continue;
        if (inServices && parents.length === 1)
            services.set(key, { args: new Set(), environment: new Set() });
        parents.push({ indent: line.indent, key });
    }
    return { hostNames, services };
}
