import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

const maxFileBytes = 2 * 1024 * 1024;
const maxFiles = 4096;
const extensions = [
    ".ts",
    ".tsx",
    ".cts",
    ".mts",
    ".js",
    ".jsx",
    ".cjs",
    ".mjs",
    ".py",
];
const patterns = extensions.map((extension) => ":(icase)*" + extension);
const utf8 = new TextDecoder("utf-8", { fatal: true });

function git(args, maxBuffer = 8 * 1024 * 1024) {
    try {
        return utf8.decode(
            execFileSync("git", args, {
                maxBuffer,
                timeout: 15000,
                killSignal: "SIGKILL",
                stdio: ["ignore", "pipe", "pipe"],
            }),
        );
    } catch {
        throw new Error(
            `Git ${args[0]} failed. Verify the checkout, comparison base and input sizes.`,
        );
    }
}

/** Resolve the PR base in CI or compare the local working tree with its fork point. */
export function comparisonBase(args) {
    if (!args.length) return git(["merge-base", "origin/main", "HEAD"]).trim();
    const [option, ref] = args;
    if (
        args.length !== 2 ||
        option !== "--base" ||
        !/^(?:[0-9a-f]{40}|HEAD\^)$/.test(ref)
    ) {
        throw new Error(
            "Usage: check-function-size.mjs [--base <commit SHA or HEAD^>]",
        );
    }
    return ref;
}

/** Classify tracked and new hand-written code including tests, tooling and sidecars. */
export function language(file) {
    const path = file.toLowerCase();
    if (!extensions.some((extension) => path.endsWith(extension))) return null;
    return path.endsWith(".py") ? "python" : "script";
}

/** Identify test sources by directory segment or basename. */
export function testSource(file) {
    const name = file.slice(file.lastIndexOf("/") + 1);
    return (
        /(?:^|\/)(?:__tests__|tests?|tests-integration|tests-scale)\//.test(
            file,
        ) ||
        /\.(?:test|spec)\.[^.]+$/.test(name) ||
        name === "conftest.py" ||
        (name.startsWith("test_") && name.endsWith(".py"))
    );
}

function listed(args) {
    const text = git(args);
    if (!text) return [];
    const fields = text.split("\0");
    if (fields.pop() !== "")
        throw new Error("Incomplete or excessive Git change list");
    return fields;
}

/** List tracked and untracked backend scripts for repository policy checks. */
export function backendScripts() {
    return listed([
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        "backend/src",
    ]).filter((file) => language(file) === "script");
}

function changed(base) {
    const fields = listed([
        "diff",
        "--name-status",
        "-z",
        "--no-ext-diff",
        "--no-textconv",
        "--find-renames",
        "--diff-filter=ACMRTD",
        base,
        "--",
        ...patterns,
    ]);
    const files = new Map();
    const removed = new Set();
    for (let i = 0; i < fields.length;) {
        const code = fields[i++];
        const from = fields[i++];
        const file =
            code.startsWith("R") || code.startsWith("C") ? fields[i++] : from;
        if (!file) throw new Error("Invalid Git change record");
        if (code === "D" || code.startsWith("R")) removed.add(from);
        if (code === "D" || !language(file)) continue;
        const comparable =
            /^[MR]/.test(code) && language(from) === language(file);
        files.set(file, comparable ? from : null);
    }
    return { files, removed };
}

function workspaceSources(files) {
    const paths = listed([
        "ls-files",
        "-t",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--exclude=/.npm/",
        "--",
        ...patterns,
    ]);
    const known = new Set();
    for (const path of paths) {
        const file = path.slice(2);
        known.add(file);
        if (path.startsWith("? ")) files.set(file, null);
    }
    return known;
}

/** Include registered paths even if only the review record changed. */
export function reviewedFiles(base, records, prior) {
    const { files, removed } = changed(base);
    const tracked = workspaceSources(files);
    for (const { file } of [
        ...prior.exceptions.values(),
        ...prior.generated.values(),
    ]) {
        if (removed.has(file) || files.has(file)) continue;
        if (!tracked.has(file))
            throw new Error("Invalid previous function review path");
        files.set(file, file);
    }
    for (const { file } of [
        ...records.exceptions.values(),
        ...records.generated.values(),
    ]) {
        if (!language(file) || !tracked.has(file) || removed.has(file))
            throw new Error("Stale or invalid function review path");
        if (!files.has(file)) files.set(file, file);
    }
    if (files.size > maxFiles) throw new Error("Too many changed source files");
    return files;
}

/** The first change introducing the registry has no comparison file. */
export function previousReviews(base, file) {
    const present = listed(["ls-tree", "--name-only", "-z", base, "--", file]);
    return present.length
        ? JSON.parse(previousSource(base, file))
        : { exceptions: [], generated: [] };
}

/** Refuse symlinks and paths outside this checkout before loading a bounded UTF-8 input. */
export function currentSource(file) {
    if (
        !file ||
        /[\u0000-\u001f\u007f]/.test(file) ||
        file.split("/").some((x) => !x || x === ".." || x === ".")
    ) {
        throw new Error("Invalid function review path");
    }
    try {
        const info = lstatSync(file);
        if (
            !info.isFile() ||
            info.size > maxFileBytes ||
            realpathSync(file) !== resolve(file)
        )
            throw new Error();
        return utf8.decode(readFileSync(file));
    } catch {
        throw new Error(
            `Cannot read ${file} as regular UTF-8 input within 2 MiB. Check for stale reviews.`,
        );
    }
}

/** Read the previous blob directly without text conversion, filters or checkout changes. */
export function previousSource(base, file) {
    return git(["cat-file", "blob", base + ":" + file], maxFileBytes);
}
