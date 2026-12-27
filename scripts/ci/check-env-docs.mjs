#!/usr/bin/env node

/**
 * Requires every environment variable that shipped code reads to be documented
 * and to reach each container that runs the code, in both Compose stacks.
 *
 * Only an entry in the environment or build arguments of a service counts, and
 * only when the host can set its value. A comment or a line in .env.example does
 * not. In addition, every setting that
 * .env.example offers must be one that a Compose file takes from the host.
 *
 * The scan sees static names only. It follows the shared Python helpers and
 * names held in a constant of the same file, but not destructured names or names
 * built at run time. It checks which host variable an entry names, not the value
 * that an unusual expression such as ${NAME:+1} gives.
 *
 * Deliberate gaps belong in env-docs-exceptions.mjs, with a reason.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseComposeEnvironment } from "./compose-environment.mjs";
import { EXCEPTIONS } from "./env-docs-exceptions.mjs";

const MAX_SCANNED_DIRECTORIES = 10_000;
const MAX_DIRECTORY_ENTRIES = 100_000;
const MAX_SOURCE_BYTES = 2_000_000;
const DOCS_SURFACE = "docs/ENVIRONMENT_VARIABLES.md";
const EXAMPLE_FILE = ".env.example";
const HOST_SURFACE = "Compose host variables";
const SPLIT_FILE = "docker-compose.yml";
const AIO_FILE = "docker-compose.aio.yml";
const AIO_CONTAINER = `${AIO_FILE}:soundspan`;
const COMPOSE_FILES = Object.freeze([
    SPLIT_FILE,
    AIO_FILE,
    "docker-compose.services.yml",
]);
const split = (service) => `${SPLIT_FILE}:${service}`;

// Which containers run the code below each path. The first match wins.
const READERS = Object.freeze([
    {
        prefix: "backend/src/",
        containers: [split("backend"), split("backend-worker"), AIO_CONTAINER],
    },
    {
        prefix: "backend/databaseUrl.js",
        containers: [split("backend"), split("backend-worker"), AIO_CONTAINER],
    },
    {
        prefix: "backend/docker-entrypoint.sh",
        containers: [split("backend")],
    },
    { prefix: "frontend/", containers: [split("frontend"), AIO_CONTAINER] },
    { prefix: "Dockerfile", containers: [AIO_CONTAINER] },
    {
        prefix: "services/audio-analyzer/",
        containers: [split("audio-analyzer"), AIO_CONTAINER],
    },
    {
        prefix: "services/vibe-provider-dclap/",
        containers: [split("vibe-provider-dclap"), AIO_CONTAINER],
    },
    {
        prefix: "services/tidal-streamer/",
        containers: [split("tidal-streamer")],
    },
    {
        prefix: "services/ytmusic-streamer/",
        containers: [split("ytmusic-streamer")],
    },
    // Shared helpers, with the services that import them.
    {
        prefix: "services/common/database_url.py",
        containers: [split("audio-analyzer"), AIO_CONTAINER],
    },
    {
        prefix: "services/common/sidecar_runtime_utils.py",
        containers: [
            split("vibe-provider-dclap"),
            split("tidal-streamer"),
            split("ytmusic-streamer"),
            AIO_CONTAINER,
        ],
    },
    {
        prefix: "services/common/",
        containers: [
            split("audio-analyzer"),
            split("vibe-provider-dclap"),
            split("tidal-streamer"),
            split("ytmusic-streamer"),
            AIO_CONTAINER,
        ],
    },
]);

// Names that Compose sets from a differently named host variable, by container.
const HOST_ALIASES = Object.freeze({
    [split("audio-analyzer")]: {
        BATCH_SIZE: "AUDIO_ANALYSIS_BATCH_SIZE",
        BRPOP_TIMEOUT: "AUDIO_BRPOP_TIMEOUT",
        MODEL_IDLE_TIMEOUT: "AUDIO_MODEL_IDLE_TIMEOUT",
        NUM_WORKERS: "AUDIO_ANALYSIS_WORKERS",
        SLEEP_INTERVAL: "AUDIO_ANALYSIS_INTERVAL",
        THREADS_PER_WORKER: "AUDIO_ANALYSIS_THREADS_PER_WORKER",
    },
    [split("vibe-provider-dclap")]: {
        DCLAP_IMAGE_VERSION: "VERSION",
        MODEL_IDLE_TIMEOUT: "DCLAP_MODEL_IDLE_TIMEOUT",
    },
    [split("ytmusic-streamer")]: { DEBUG: "YTMUSIC_DEBUG" },
});

const EXCLUDED_NAMES = new Set([
    "CI", // CI runners inject their execution marker.
    "HOME", // The operating system supplies the process home directory.
    "HOSTNAME", // Container runtimes inject the running container hostname.
    "JEST_WORKER_ID", // Jest injects its worker identifier during tests.
    "NODE_ENV", // Node tooling supplies the standard runtime mode.
    "PATH", // The shell supplies the executable search path.
    "PWD", // The shell supplies the process working directory.
    "SCALE_TESTS", // The opt-in scale-test harness owns this test-only flag.
    "TZ", // The runtime or operating system supplies the process timezone.
]);

// Kubernetes service discovery injects KUBERNETES_* values into pods.
function isExcludedName(name) {
    return EXCLUDED_NAMES.has(name) || name.startsWith("KUBERNETES_");
}

// Tests, developer tools and build output, none of which run in a container.
const EXCLUDED_DIRECTORIES = new Set([
    ".next",
    "__tests__",
    "coverage",
    "node_modules",
    "scripts",
    "tests",
    "tests-integration",
    "tests-scale",
]);

function isExcludedSource(relativePath) {
    return (
        relativePath
            .split("/")
            .slice(0, -1)
            .some((part) => EXCLUDED_DIRECTORIES.has(part)) ||
        /\.(?:test|spec)\.[a-z]+$/.test(relativePath) ||
        /^playwright\./.test(path.posix.basename(relativePath))
    );
}

function sourceFiles(repoRoot, relativeRoot, extensions) {
    const root = path.join(repoRoot, relativeRoot);
    if (!fs.existsSync(root)) return [];
    if (fs.statSync(root).isFile()) return [root];
    const pending = [root];
    const files = [];
    let scannedDirectories = 0;
    while (pending.length > 0 && scannedDirectories < MAX_SCANNED_DIRECTORIES) {
        const directory = pending.pop();
        scannedDirectories += 1;
        const entries = fs.readdirSync(directory, { withFileTypes: true });
        if (entries.length > MAX_DIRECTORY_ENTRIES) {
            throw new Error(
                `${directory} exceeds ${MAX_DIRECTORY_ENTRIES} directory entries`,
            );
        }
        for (const entry of entries) {
            const entryPath = path.join(directory, entry.name);
            if (entry.isDirectory() && !EXCLUDED_DIRECTORIES.has(entry.name))
                pending.push(entryPath);
            if (
                !entry.isFile() ||
                !extensions.includes(path.extname(entry.name))
            )
                continue;
            const relativePath = path
                .relative(repoRoot, entryPath)
                .split(path.sep)
                .join("/");
            if (!isExcludedSource(relativePath)) files.push(entryPath);
        }
    }
    if (pending.length > 0) {
        throw new Error(
            `Environment-variable scan exceeded ${MAX_SCANNED_DIRECTORIES} directories`,
        );
    }
    return files.sort();
}

function readSource(filePath) {
    const size = fs.statSync(filePath).size;
    if (size > MAX_SOURCE_BYTES) {
        throw new Error(`${filePath} exceeds ${MAX_SOURCE_BYTES} bytes`);
    }
    return fs.readFileSync(filePath, "utf8");
}

function matchNames(source, patterns) {
    const matches = [];
    for (const pattern of patterns) {
        for (const match of source.matchAll(pattern)) {
            const name = match.groups?.name;
            if (name !== undefined && !isExcludedName(name)) {
                matches.push({ index: match.index, name });
            }
        }
    }
    return matches;
}

function javascriptEnvReads(source) {
    // Also matches env.NAME and environment.NAME, an injected process.env.
    return matchNames(source, [
        /(?<![\w$.])(?:process\.)?env(?:ironment)?\??\.(?<name>[A-Z][A-Z0-9_]*)\b(?!\s*=(?!=))/g,
        /(?<![\w$.])(?:process\.)?env(?:ironment)?\s*(?:\?\.)?\[\s*["'](?<name>[A-Z][A-Z0-9_]*)["']\s*\](?!\s*=(?!=))/g,
    ]);
}

/** Reads such as os.getenv(FLAG_NAME), where the file sets FLAG_NAME = "NAME". */
function pythonIndirectReads(source) {
    const reads = source.matchAll(
        /\b(?:os\.getenv|os\.environ\.get|env_int|env_float)\s*\(\s*(?<constant>[A-Za-z_]\w*)\s*[,)]/g,
    );
    return [...reads].flatMap(({ groups }) =>
        matchNames(source, [
            new RegExp(
                `\\b${groups.constant}(?:\\s*:\\s*str)?\\s*=\\s*["'](?<name>[A-Z][A-Z0-9_]*)["']`,
                "g",
            ),
        ]),
    );
}

function pythonEnvReads(source) {
    const direct = matchNames(source, [
        /\bos\.environ\s*\[\s*["'](?<name>[A-Z][A-Z0-9_]*)["']\s*\](?!\s*=(?!=))/g,
        /["'](?<name>[A-Z][A-Z0-9_]*)["']\s+(?:not\s+)?in\s+os\.environ\b/g,
        /\b(?:os\.environ|environment)\.get\s*\(\s*["'](?<name>[A-Z][A-Z0-9_]*)["']/g,
        /\bos\.getenv\s*\(\s*["'](?<name>[A-Z][A-Z0-9_]*)["']/g,
        /\b(?:env_int|env_float|get_blocking_socket_timeout)\s*\(\s*["'](?<name>[A-Z][A-Z0-9_]*)["']/g,
    ]);
    return [...direct, ...pythonIndirectReads(source)];
}

function shellEnvReads(source) {
    // ${NAME:-default} and ${NAME:?message} read a variable from outside.
    return matchNames(source, [/\$\{(?<name>[A-Z][A-Z0-9_]*):?[-?]/g]);
}

const SCANS = Object.freeze([
    { root: "backend/src", extensions: [".ts"], findReads: javascriptEnvReads },
    {
        root: "frontend",
        extensions: [".js", ".mjs", ".ts", ".tsx"],
        findReads: javascriptEnvReads,
    },
    { root: "services", extensions: [".py"], findReads: pythonEnvReads },
    { root: "backend/databaseUrl.js", findReads: javascriptEnvReads },
    { root: "backend/docker-entrypoint.sh", findReads: shellEnvReads },
    { root: "frontend/docker-entrypoint.sh", findReads: shellEnvReads },
    {
        root: "services/ytmusic-streamer/docker-entrypoint.sh",
        findReads: shellEnvReads,
    },
    { root: "Dockerfile", findReads: shellEnvReads },
]);

function lineNumberAt(source, index) {
    return (source.slice(0, index).match(/\n/g)?.length ?? 0) + 1;
}

function addFileReads(repoRoot, filePath, findReads, locationsByName) {
    const source = readSource(filePath);
    const relativePath = path
        .relative(repoRoot, filePath)
        .split(path.sep)
        .join("/");
    for (const { index, name } of findReads(source)) {
        const location = `${relativePath}:${lineNumberAt(source, index)}`;
        const locations = locationsByName.get(name) ?? new Set();
        locations.add(location);
        locationsByName.set(name, locations);
    }
}

export function collectEnvReads(repoRoot) {
    const locationsByName = new Map();
    for (const { root, extensions, findReads } of SCANS) {
        for (const filePath of sourceFiles(repoRoot, root, extensions)) {
            addFileReads(repoRoot, filePath, findReads, locationsByName);
        }
    }
    return Object.fromEntries(
        [...locationsByName.entries()]
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([name, locations]) => [name, [...locations].sort()]),
    );
}

function isDocumented(docs, name) {
    // Its own table row, or `service:NAME` in the container column of the host
    // variable that Compose sets it from. A mention elsewhere explains nothing.
    return new RegExp(
        `^\\|\\s*(?:\`${name}\`|[^|]*\\|[^|]*\`[a-z-]+:${name}\`)`,
        "m",
    ).test(docs);
}

function containersReading(locations) {
    const containers = locations.flatMap(
        (location) =>
            READERS.find(({ prefix }) => location.startsWith(prefix))
                ?.containers ?? [],
    );
    return [...new Set(containers)].sort();
}

function readComposeFiles(repoRoot) {
    return COMPOSE_FILES.filter((file) =>
        fs.existsSync(path.join(repoRoot, file)),
    ).map((file) => ({
        file,
        ...parseComposeEnvironment(readSource(path.join(repoRoot, file))),
    }));
}

function variablesByContainer(composeFiles) {
    return new Map(
        composeFiles.flatMap(({ file, services }) =>
            [...services].map(([service, blocks]) => [
                `${file}:${service}`,
                blocks,
            ]),
        ),
    );
}

/**
 * Say how a container misses a variable, or return null when the host can set it.
 * The frontend build inlines NEXT_PUBLIC_ names, so these are build arguments.
 */
function containerGap(container, blocks, name) {
    const isBuildTime = name.startsWith("NEXT_PUBLIC_");
    const sources = (isBuildTime ? blocks?.args : blocks?.environment)?.get(
        name,
    );
    if (sources === undefined) return container;
    if (sources.length === 0) return `${container} (fixed)`;
    const expected = HOST_ALIASES[container]?.[name] ?? name;
    return sources.includes(expected)
        ? null
        : `${container} (set from ${sources.join(", ")})`;
}

/** Settings offered by .env.example that no Compose file takes from the host. */
function findExampleGaps(repoRoot, composeFiles) {
    const example = readSource(path.join(repoRoot, EXAMPLE_FILE));
    const offered = matchNames(example, [
        /^(?:# ?)?(?<name>[A-Z][A-Z0-9_]*)=/gm,
    ]);
    return offered
        .filter(
            ({ name }) =>
                !composeFiles.some(({ hostNames }) => hostNames.has(name)),
        )
        .map(({ index, name }) => ({
            locations: [`${EXAMPLE_FILE}:${lineNumberAt(example, index)}`],
            missingSurfaces: [HOST_SURFACE],
            name,
        }));
}

/** List each variable with the documentation and containers that it misses. */
export function findEnvDocGaps(repoRoot, reads = collectEnvReads(repoRoot)) {
    const docs = readSource(path.join(repoRoot, DOCS_SURFACE));
    const composeFiles = readComposeFiles(repoRoot);
    const provided = variablesByContainer(composeFiles);
    const readGaps = Object.entries(reads).map(([name, locations]) => ({
        locations,
        missingSurfaces: [
            ...(isDocumented(docs, name) ? [] : [DOCS_SURFACE]),
            ...containersReading(locations)
                .map((container) =>
                    containerGap(container, provided.get(container), name),
                )
                .filter((gap) => gap !== null),
        ],
        name,
    }));
    return [
        ...readGaps.filter(({ missingSurfaces }) => missingSurfaces.length > 0),
        ...findExampleGaps(repoRoot, composeFiles),
    ];
}

function exceptionPairs(exceptions) {
    return exceptions.flatMap(({ names, reason, surfaces }) => {
        if (!reason?.trim()) {
            throw new Error(`Exception for ${names.join(", ")} has no reason`);
        }
        return names.flatMap((name) =>
            surfaces.map((surface) => `${name} @ ${surface}`),
        );
    });
}

/** Remove the documented exceptions and report the ones that match nothing. */
export function analyzeEnvDocs(gaps, exceptions = EXCEPTIONS) {
    const excused = exceptionPairs(exceptions);
    const excusedSet = new Set(excused);
    const present = new Set(
        gaps.flatMap(({ missingSurfaces, name }) =>
            missingSurfaces.map((surface) => `${name} @ ${surface}`),
        ),
    );
    const newGaps = gaps
        .map((gap) => ({
            ...gap,
            missingSurfaces: gap.missingSurfaces.filter(
                (surface) => !excusedSet.has(`${gap.name} @ ${surface}`),
            ),
        }))
        .filter(({ missingSurfaces }) => missingSurfaces.length > 0);
    const unusedExceptions = excused.filter((pair) => !present.has(pair));
    return {
        exceptionCount: excused.length,
        newGaps,
        ok: newGaps.length === 0,
        unusedExceptions,
    };
}

function gapLine(gap) {
    return `${gap.name}: read at ${gap.locations.join(", ")}; not settable in ${gap.missingSurfaces.join(", ")}`;
}

/** Turn a result into the lines for stdout and stderr. */
export function formatEnvDocsReport(result, scannedCount) {
    const stdout = [];
    const stderr = [];
    if (result.ok) {
        stdout.push(
            `Environment-variable documentation guardrail passed (${scannedCount} variables, ${result.exceptionCount} exceptions).`,
        );
    } else {
        stderr.push("Environment-variable documentation guardrail failed:");
        stderr.push(...result.newGaps.map(gapLine));
    }
    if (result.unusedExceptions.length > 0) {
        stdout.push("Exceptions without a gap, to remove:");
        stdout.push(...result.unusedExceptions);
    }
    return { stderr, stdout };
}

function runCli() {
    const repoRoot = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../..",
    );
    const reads = collectEnvReads(repoRoot);
    const result = analyzeEnvDocs(findEnvDocGaps(repoRoot, reads));
    const report = formatEnvDocsReport(result, Object.keys(reads).length);
    for (const line of report.stdout) console.log(line);
    for (const line of report.stderr) console.error(line);
    process.exitCode = result.ok ? 0 : 1;
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    runCli();
}
