// Runs inside a backend image, from the backend directory. See backend-runtime-files.sh.
const path = require("node:path");

// The backend validates its environment on import. Nothing connects to these.
const PLACEHOLDER_ENVIRONMENT = {
    DATABASE_URL: "postgresql://check:check@127.0.0.1:1/check",
    REDIS_URL: "redis://127.0.0.1:1",
    SESSION_SECRET: "placeholder-for-the-runtime-file-check",
    SETTINGS_ENCRYPTION_KEY: "placeholder-for-the-runtime-file-check",
    INTERNAL_API_SECRET: "placeholder-for-the-runtime-file-check",
    MUSIC_PATH: "/tmp",
};

// One path from each source that a build has lost before: route comments that the
// compiler drops, and a route directory that the scan did not include.
const REQUIRED_PATHS = ["/health", "/api/discover/current"];

function loadCompiled(modulePath) {
    return require(path.join(process.cwd(), "dist", modulePath));
}

function findApiDescriptionProblem() {
    const { swaggerSpec } = loadCompiled("config/swagger.js");
    const paths = swaggerSpec.paths ?? {};
    const missing = REQUIRED_PATHS.filter((required) => !(required in paths));
    if (missing.length === 0) return null;
    return `The API description has ${Object.keys(paths).length} paths and misses ${missing.join(", ")}.`;
}

function findVocabularyProblem() {
    const { loadVocabulary } = loadCompiled("services/vibeVocabulary.js");
    const terms = loadVocabulary()?.terms ?? {};
    return Object.keys(terms).length > 0
        ? null
        : "The vibe vocabulary is missing or empty.";
}

Object.assign(process.env, PLACEHOLDER_ENVIRONMENT);
const problems = [findApiDescriptionProblem(), findVocabularyProblem()].filter(
    Boolean,
);
for (const problem of problems) console.error(problem);
if (problems.length === 0) console.log("Backend runtime file check passed.");
// Imported modules can keep the event loop alive.
process.exit(problems.length === 0 ? 0 : 1);
