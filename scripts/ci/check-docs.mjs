#!/usr/bin/env node

/**
 * Finds documentation that names something that does not exist:
 * - relative links and heading anchors in every Markdown file
 * - files, tests and pages in docs/FEATURE_INDEX.json
 * - source files and tests in docs/TEST_MATRIX.md and the frontend feature READMEs
 * - the status of each design document in docs/README.md
 *
 * Changelogs, release notes and upgrade guides describe the past. Only the link
 * check reads them.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
    markdownAnchors,
    markdownCode,
    markdownLinks,
    withoutBlocks,
} from "./docs-markdown.mjs";

const FEATURE_INDEX = "docs/FEATURE_INDEX.json";
const TEST_MATRIX = "docs/TEST_MATRIX.md";
const DOCS_INDEX = "docs/README.md";
const DESIGN_ROOT = "docs/designs/";
const FEATURE_README = /^frontend\/features\/(?:.+\/)?README\.md$/;
const PAGE_ROOT = "frontend/app";
const FEATURE_ROOT = "frontend/features/";
const EXTERNAL_LINK = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
// A file with a known extension, or a folder such as `discover/`.
const SOURCE_NAME = /^[\w.@*/[\]-]*(?:\w\/|\.(?:ts|tsx|js|mjs|py|sh|md))$/;
const TEST_FILE =
    /(?:\.(?:test|spec|journey)\.[a-z]+$|(?:^|\/)test_[^/]+\.py$)/;
const DESIGN_ROW =
    /^\|[^|\n]*\]\((?:\.\/)?(designs\/[^\s)|#]+)[^)|\n]*\)\s*\|([^|\n]*)\|/gm;
// AGENTS.md defines the values. A partial status says what is missing.
const STATUS =
    /\bStatus:\s*\**\s*(?:(design phase|superseded|shipped)(?![\w-])(?!\**\s*\(partial)|shipped\**\s*\(partial:[ \t]*[^\s)][^)\n]*\))/i;

/**
 * Known problems that a different change owns. Each entry needs a reason. An
 * entry that no longer matches a problem fails the check, so the list can only
 * shrink.
 */
const BASELINE = Object.freeze([]);

/** Match one path segment. A star stands for any text, and no text is read twice. */
function segmentMatches(pattern, text) {
    const parts = pattern.split(/\*+/);
    const first = parts.shift();
    const last = parts.pop();
    if (last === undefined) return first === text;
    if (!text.startsWith(first)) return false;
    let position = first.length;
    for (const part of parts) {
        const found = text.indexOf(part, position);
        if (found === -1) return false;
        position = found + part.length;
    }
    return text.length - last.length >= position && text.endsWith(last);
}

function segmentsMatch(patterns, segments) {
    return (
        segments.length === patterns.length &&
        patterns.every((pattern, place) =>
            segmentMatches(pattern, segments[place]),
        )
    );
}

/** Match a glob against the end of a path. One `**` stands for any folders. */
function globMatches(glob, file) {
    const [head, tail] = glob.includes("**/")
        ? glob.split("**/", 2)
        : ["", glob];
    const first = head.split("/").slice(0, -1);
    const last = tail.split("/");
    const segments = file.split("/");
    const end = segments.length - last.length;
    const middle = end - first.length;
    if (middle < 0 || !segmentsMatch(last, segments.slice(end))) return false;
    // Without a `**`, the first part is empty and matches at once.
    return Array.from({ length: middle + 1 }).some((_, start) =>
        segmentsMatch(first, segments.slice(start, start + first.length)),
    );
}

/** Index the repository paths for exact, folder, name and suffix lookups. */
export function createFileIndex(files) {
    const known = new Set(files);
    const folders = new Set();
    for (const file of files) {
        let folder = path.posix.dirname(file);
        while (folder !== "." && !folders.has(folder)) {
            folders.add(folder);
            folder = path.posix.dirname(folder);
        }
    }
    const rooted = files.map((file) => `/${file}`);
    return {
        files,
        has: (name) => {
            const folder = name.replace(/\/$/, "");
            return known.has(name) || folders.has(folder);
        },
        hasSuffix: (name, root = "") =>
            rooted.some(
                (file) =>
                    file.startsWith(`/${root}`) && file.endsWith(`/${name}`),
            ),
        hasMatch: (glob, root = "") =>
            files.some(
                (file) => file.startsWith(root) && globMatches(glob, file),
            ),
    };
}

function decoded(text) {
    try {
        return decodeURIComponent(text);
    } catch {
        return null;
    }
}

function linkProblem(file, target, index, anchorsOf) {
    if (target === "" || EXTERNAL_LINK.test(target)) return null;
    const [, address, rawAnchor] = /^([^#]*)#?([\s\S]*)$/.exec(target);
    const location = decoded(address.split("?", 1)[0]);
    const anchor = decoded(rawAnchor);
    if (location === null || anchor === null)
        return "has a malformed percent code";
    const resolved = location.startsWith("/")
        ? location.slice(1)
        : path.posix.join(path.posix.dirname(file), location);
    const linked = location === "" ? file : path.posix.normalize(resolved);
    if (linked !== "." && linked !== "./" && !index.has(linked))
        return "links to a missing file";
    if (!anchor || !linked.endsWith(".md")) return null;
    return anchorsOf(linked).has(anchor) ? null : "links to a missing heading";
}

/** Check the relative links of all Markdown files. */
export function findBrokenLinks(index, read) {
    const anchors = new Map();
    const anchorsOf = (file) => {
        if (!anchors.has(file)) anchors.set(file, markdownAnchors(read(file)));
        return anchors.get(file);
    };
    return index.files
        .filter((file) => file.endsWith(".md"))
        .flatMap((file) =>
            markdownLinks(read(file)).flatMap(({ target, line }) => {
                const problem = linkProblem(file, target, index, anchorsOf);
                return problem ? [{ file, line, name: target, problem }] : [];
            }),
        );
}

function pageExists(index, route) {
    const folder = route === "/" ? "" : route;
    return index.has(`${PAGE_ROOT}${folder}/page.tsx`);
}

/** Say where each list of a feature points. A new list needs a rule here. */
const FEATURE_LISTS = Object.freeze({
    "frontend.feature_dirs": (index, name) => index.has(FEATURE_ROOT + name),
    "frontend.routes": pageExists,
    "frontend.components": (index, name) => index.has(FEATURE_ROOT + name),
    "frontend.hooks": (index, name) => index.has(FEATURE_ROOT + name),
    "frontend.api": (index, name) => index.has(`frontend/${name}`),
    "backend.routes": (index, name) => index.has(`backend/src/routes/${name}`),
    "backend.services": (index, name) =>
        index.has(`backend/src/services/${name}`),
    "backend.workers": (index, name) =>
        index.has(`backend/src/workers/${name}`),
});

/** The name of a test list starts with the tree that holds its tests. */
const TEST_ROOTS = Object.freeze([
    ["backend_route", "backend/src/routes/"],
    ["backend_", "backend/"],
    ["frontend", "frontend/"],
    ["sidecar_", "services/"],
]);

function testRule(list) {
    const root = TEST_ROOTS.find(([prefix]) => list.startsWith(prefix))?.[1];
    if (!root) return undefined;
    return (index, name) => TEST_FILE.test(name) && index.hasSuffix(name, root);
}

function featureRule(section, list) {
    return section === "tests"
        ? testRule(list)
        : FEATURE_LISTS[`${section}.${list}`];
}

function featureProblems(index, feature) {
    const problems = [];
    for (const section of ["frontend", "backend", "tests"]) {
        for (const [list, names] of Object.entries(feature[section] ?? {})) {
            const place = `${feature.id}: ${section}.${list}`;
            const exists = featureRule(section, list);
            if (!exists) {
                problems.push({ name: place, problem: "is an unknown list" });
                continue;
            }
            for (const name of names.filter((item) => !exists(index, item)))
                problems.push({
                    name: `${place}: ${name}`,
                    problem: "does not exist",
                });
        }
    }
    return problems;
}

/** Check the names in the feature index. */
export function findMissingFeatureNames(index, read) {
    const { coverage, features } = JSON.parse(read(FEATURE_INDEX));
    const missingFolders = coverage.frontend_feature_dirs
        .filter((name) => !index.has(FEATURE_ROOT + name))
        .map((name) => ({ name, problem: "does not exist" }));
    return [
        ...missingFolders,
        ...features.flatMap((feature) => featureProblems(index, feature)),
    ].map((problem) => ({ file: FEATURE_INDEX, ...problem }));
}

function existsBelow(index, root, name) {
    const target = path.posix.join(root, name);
    return target.includes("*")
        ? index.hasMatch(target, target.split("*", 1)[0])
        : index.has(target);
}

/**
 * A feature README names files relative to its own folder, to the repository, to
 * `frontend` or `backend`, or to a folder that the README names itself.
 */
function featureFileRule(index, file, source) {
    const named = [...source.matchAll(/`([\w/-]+)\/`/g)].map(
        (match) => match[1],
    );
    const roots = [path.posix.dirname(file), "", "frontend", "backend"];
    return (name) =>
        // A README can discuss a folder that does not exist yet.
        name.endsWith("/") ||
        [...roots, ...named].some((root) => existsBelow(index, root, name));
}

/** The test matrix names tests, and route modules without their folder. */
function matrixFileRule(index) {
    const roots = ["backend/src/routes/", "backend/", ""];
    return (name) => {
        if (TEST_FILE.test(name))
            return name.includes("*")
                ? index.hasMatch(name)
                : index.hasSuffix(name);
        return roots.some((root) => existsBelow(index, root, name));
    };
}

function missingNamesInFile(index, file, source) {
    const exists = FEATURE_README.test(file)
        ? featureFileRule(index, file, source)
        : matrixFileRule(index);
    return markdownCode(source).flatMap(({ code, line }) =>
        code
            .split(/[\s()'";,=]+/)
            .filter((word) => SOURCE_NAME.test(word) && !exists(word))
            .map((name) => ({ file, line, name, problem: "does not exist" })),
    );
}

/** Check each file name and glob that a list of files puts in code format. */
export function findMissingFileNames(index, read) {
    return index.files
        .filter((file) => file === TEST_MATRIX || FEATURE_README.test(file))
        .flatMap((file) => missingNamesInFile(index, file, read(file)));
}

function statusOf(document) {
    const match = STATUS.exec(document);
    if (!match) return null;
    return match[1]?.toLowerCase() ?? "shipped (partial)";
}

function tableStatuses(source) {
    const statuses = new Map();
    for (const [, target, status] of withoutBlocks(source).matchAll(
        DESIGN_ROW,
    )) {
        const file = `docs/${decoded(target) ?? target}`;
        const listed = statuses.get(file) ?? [];
        statuses.set(file, [...listed, status.trim().toLowerCase()]);
    }
    return statuses;
}

function statusProblem(file, status, listed) {
    if (status === null)
        return { file, name: "Status:", problem: "is missing or invalid" };
    if (listed.length === 1 && listed[0] === status) return null;
    const problem =
        listed.length === 0
            ? "has no row in the status table"
            : `is "${listed.join('" and "')}" in the status table, but the document says "${status}"`;
    return { file: DOCS_INDEX, name: file, problem };
}

/** Compare the status table with the status line of each design document. */
export function findStatusMismatches(index, read) {
    const table = tableStatuses(read(DOCS_INDEX));
    return index.files
        .filter((file) => file.startsWith(DESIGN_ROOT) && file.endsWith(".md"))
        .map((file) =>
            statusProblem(file, statusOf(read(file)), table.get(file) ?? []),
        )
        .filter((problem) => problem !== null);
}

/** Split problems into new ones and entries of the baseline that are fixed. */
export function applyBaseline(problems, baseline) {
    if (baseline.some((entry) => !entry.reason?.trim()))
        throw new Error("Each entry of BASELINE needs a reason");
    const key = ({ file, name }) => `${file}\0${name}`;
    const found = new Set(problems.map(key));
    const accepted = new Set(baseline.map(key));
    return {
        fresh: problems.filter((problem) => !accepted.has(key(problem))),
        stale: baseline.filter((entry) => !found.has(key(entry))),
    };
}

/** Run every check on one repository tree. */
export function findDocumentationProblems(files, read) {
    const index = createFileIndex(files);
    return [
        findBrokenLinks,
        findMissingFeatureNames,
        findMissingFileNames,
        findStatusMismatches,
    ].flatMap((check) => check(index, read));
}

function repositoryFiles(repoRoot) {
    const output = execFileSync("git", ["ls-files", "-z"], {
        cwd: repoRoot,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 30_000,
    });
    return output
        .split("\0")
        .filter((file) => file && fs.existsSync(path.join(repoRoot, file)));
}

function describe({ file, line, name, problem }) {
    return `${line ? `${file}:${line}` : file}: ${name} ${problem}`;
}

function runCli() {
    const repoRoot = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../..",
    );
    const files = repositoryFiles(repoRoot);
    const read = (file) => fs.readFileSync(path.join(repoRoot, file), "utf8");
    const problems = findDocumentationProblems(files, read);
    const { fresh, stale } = applyBaseline(problems, BASELINE);
    if (fresh.length === 0 && stale.length === 0) {
        console.log(
            `Documentation check passed (${BASELINE.length} known problems).`,
        );
        return;
    }
    console.error("Documentation check failed:");
    for (const problem of fresh) console.error(describe(problem));
    for (const { file, name } of stale)
        console.error(`${file}: ${name} is fixed. Remove it from BASELINE.`);
    process.exitCode = 1;
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    runCli();
}
