// Runs inside a backend image, from the backend directory. The first argument is
// the directory with the route source. See backend-runtime-files.sh.
const fs = require("node:fs");
const path = require("node:path");

// The backend validates its environment on import. Nothing connects to these.
const PLACEHOLDER_SECRET = "placeholder-for-the-runtime-file-check";
const PLACEHOLDER_ENVIRONMENT = {
    DATABASE_URL: "postgresql://check:check@127.0.0.1:1/check",
    REDIS_URL: "redis://127.0.0.1:1",
    SESSION_SECRET: PLACEHOLDER_SECRET,
    SETTINGS_ENCRYPTION_KEY: PLACEHOLDER_SECRET,
    INTERNAL_API_SECRET: PLACEHOLDER_SECRET,
    MUSIC_PATH: "/tmp",
};

function loadCompiled(modulePath) {
    return require(path.join(process.cwd(), "dist", modulePath));
}

function listRouteFiles(routesDirectory) {
    return fs
        .readdirSync(routesDirectory, { recursive: true })
        .filter((file) => file.endsWith(".ts") && !file.includes("__tests__"))
        .map((file) => path.join(routesDirectory, file));
}

/** Read the paths from the text, so that a gap in the build's own scan shows. */
function findDocumentedPaths(source) {
    const comments = source.match(/\/\*\*[\s\S]*?\*\//g) ?? [];
    return comments
        .filter((comment) => /@(openapi|swagger)\b/.test(comment))
        .flatMap((comment) => [...comment.matchAll(/^\s*\*\s+(\/\S*):\s*$/gm)])
        .map((match) => match[1]);
}

function findApiDescriptionProblem(routesDirectory) {
    const documented = new Set(
        listRouteFiles(routesDirectory).flatMap((file) =>
            findDocumentedPaths(fs.readFileSync(file, "utf8")),
        ),
    );
    if (documented.size === 0) return "The route source documents no paths.";
    const { swaggerSpec } = loadCompiled("config/swagger.js");
    const described = swaggerSpec.paths ?? {};
    const missing = [...documented].filter((route) => !(route in described));
    if (missing.length === 0) return null;
    return `The API description misses ${missing.length} of ${documented.size} paths, for example ${missing.slice(0, 3).join(", ")}.`;
}

function findVocabularyProblem() {
    const { loadVocabulary } = loadCompiled("services/vibeVocabulary.js");
    const terms = loadVocabulary()?.terms ?? {};
    return Object.keys(terms).length > 0
        ? null
        : "The vibe vocabulary is missing or empty.";
}

Object.assign(process.env, PLACEHOLDER_ENVIRONMENT);
const problems = [
    findApiDescriptionProblem(process.argv[2]),
    findVocabularyProblem(),
].filter(Boolean);
for (const problem of problems) console.error(problem);
if (problems.length === 0) console.log("Backend runtime file check passed.");
// Imported modules can keep the event loop alive.
process.exit(problems.length === 0 ? 0 : 1);
