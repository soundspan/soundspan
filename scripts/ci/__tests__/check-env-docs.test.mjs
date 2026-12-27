import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
    analyzeEnvDocs,
    collectEnvReads,
    findEnvDocGaps,
    formatEnvDocsReport,
} from "../check-env-docs.mjs";
import { parseComposeEnvironment } from "../compose-environment.mjs";
import { EXCEPTIONS } from "../env-docs-exceptions.mjs";

function writeFixture(root, relativePath, source) {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source);
}

function createFixture(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "env-docs-"));
    fs.mkdirSync(path.join(root, "backend/src"), { recursive: true });
    fs.mkdirSync(path.join(root, "services"), { recursive: true });
    for (const [relativePath, source] of Object.entries(files)) {
        writeFixture(root, relativePath, source);
    }
    return root;
}

test("collects static production env reads and excludes tests, writes, and runtime names", () => {
    const root = createFixture({
        "backend/src/config.ts": [
            "const alpha = process.env.ALPHA_TOKEN;",
            "const lower = process.env.npm_package_version;",
            "const runtime = process.env.NODE_ENV;",
            "const injected = process.env.KUBERNETES_SERVICE_HOST;",
            "process.env.WRITTEN = alpha;",
            'const same = process.env["BRACKET"] === "x";',
        ].join("\n"),
        "backend/src/config.test.ts": "process.env.TEST_ONLY;",
        "backend/src/__tests__/fixture.ts": "process.env.TEST_ONLY;",
        "backend/src/tests-integration/fixture.ts":
            "process.env.INTEGRATION_ONLY;",
        "services/example/app.py": [
            'first = os.environ["PYTHON_TOKEN"]',
            "second = os.environ.get('PYTHON_OPTION')",
            'third = os.getenv("PYTHON_FALLBACK")',
            'duplicate = os.getenv("ALPHA_TOKEN")',
            'os.environ["WRITE_ONLY"] = "value"',
            "dynamic = os.getenv(name)",
            'compared = os.environ["COMPARED"] == "true"',
        ].join("\n"),
        "services/example/tests/test_app.py": "os.getenv('TEST_ONLY')",
    });

    try {
        assert.deepEqual(collectEnvReads(root), {
            ALPHA_TOKEN: [
                "backend/src/config.ts:1",
                "services/example/app.py:4",
            ],
            BRACKET: ["backend/src/config.ts:6"],
            COMPARED: ["services/example/app.py:7"],
            PYTHON_FALLBACK: ["services/example/app.py:3"],
            PYTHON_OPTION: ["services/example/app.py:2"],
            PYTHON_TOKEN: ["services/example/app.py:1"],
        });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("collects reads through helpers, constants, injected environments and scripts", () => {
    const root = createFixture({
        Dockerfile: 'export WORKERS="${AIO_WORKERS:-2}"\n',
        "backend/docker-entrypoint.sh":
            'attempts="${STARTUP_ATTEMPTS:-12}"\nkey="${STARTUP_KEY:?required}"\necho "$attempts"\n',
        "backend/databaseUrl.js": "return environment.DATABASE_PART;",
        "frontend/proxyTimeout.js":
            'const ms = env.PROXY_LIMIT_MS;\nconst x = env?.["INJECTED"];',
        "frontend/playwright.config.ts": "process.env.BROWSER_TEST_ONLY;",
        "frontend/scripts/smoke.mjs": "process.env.SCRIPT_ONLY;",
        "services/common/logging.py": [
            'def level(name: str = "SHARED_LEVEL"):',
            "    return os.getenv(name, '')",
        ].join("\n"),
        "services/ytmusic-streamer/stream.py": [
            'LIMIT = env_int("HELPER_INT", "200")',
            'TIMEOUT = env_float(\n    "HELPER_FLOAT", "30")',
            '_FLAG_NAME = "CONSTANT_FLAG"',
            'LIMIT_NAME = "CONSTANT_LIMIT"',
            "MAXIMUM = env_int(LIMIT_NAME, 10)",
            "FLAG = parse(os.getenv(_FLAG_NAME))",
            'IS_SET = "PRESENCE_FLAG" in os.environ',
        ].join("\n"),
    });

    try {
        assert.deepEqual(collectEnvReads(root), {
            AIO_WORKERS: ["Dockerfile:1"],
            DATABASE_PART: ["backend/databaseUrl.js:1"],
            CONSTANT_LIMIT: ["services/ytmusic-streamer/stream.py:5"],
            CONSTANT_FLAG: ["services/ytmusic-streamer/stream.py:4"],
            HELPER_FLOAT: ["services/ytmusic-streamer/stream.py:2"],
            HELPER_INT: ["services/ytmusic-streamer/stream.py:1"],
            INJECTED: ["frontend/proxyTimeout.js:2"],
            PRESENCE_FLAG: ["services/ytmusic-streamer/stream.py:8"],
            PROXY_LIMIT_MS: ["frontend/proxyTimeout.js:1"],
            SHARED_LEVEL: ["services/common/logging.py:1"],
            STARTUP_ATTEMPTS: ["backend/docker-entrypoint.sh:1"],
            STARTUP_KEY: ["backend/docker-entrypoint.sh:2"],
        });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("parses the variables of each service and ignores comments", () => {
    const { hostNames, services } = parseComposeEnvironment(
        [
            "# ${TOP_COMMENT}",
            "services:",
            "    api:",
            "        build:",
            "            args:",
            "                BUILD_ARG:",
            "        environment:",
            "            # COMMENTED: ${COMMENTED}",
            "            FIXED: 3006 # TRAILING: ${TRAILING}",
            "            NULL_FORM:",
            "            EXPLICIT_NULL: null",
            '            "QUOTED": "a # b ${INSIDE:-${NESTED:-c}}"',
            "            RENAMED: ${HOST_NAME:-5}",
            "            ESCAPED: $${NOT_HOST}",
            "        ports:",
            '            - "${API_PORT:-3006}:3006"',
            "    sidecar:",
            "        environment:",
            "        - LIST_NULL",
            '        - "LIST_QUOTED_NULL"',
            "        - LIST_VALUE=${LIST_HOST:-1}",
            '        - "LIST_QUOTED=${LIST_SECRET:?required}"',
            "        restart: unless-stopped",
            "volumes:",
            "    data:",
        ].join("\n"),
    );

    assert.deepEqual(
        Object.fromEntries(
            [...services].map(([service, { args, environment }]) => [
                service,
                {
                    args: Object.fromEntries(args),
                    environment: Object.fromEntries(environment),
                },
            ]),
        ),
        {
            api: {
                args: { BUILD_ARG: ["BUILD_ARG"] },
                environment: {
                    ESCAPED: [],
                    EXPLICIT_NULL: ["EXPLICIT_NULL"],
                    FIXED: [],
                    NULL_FORM: ["NULL_FORM"],
                    QUOTED: ["INSIDE", "NESTED"],
                    RENAMED: ["HOST_NAME"],
                },
            },
            sidecar: {
                args: {},
                environment: {
                    LIST_NULL: ["LIST_NULL"],
                    LIST_QUOTED: ["LIST_SECRET"],
                    LIST_QUOTED_NULL: ["LIST_QUOTED_NULL"],
                    LIST_VALUE: ["LIST_HOST"],
                },
            },
        },
    );
    assert.deepEqual([...hostNames].sort(), [
        "API_PORT",
        "BUILD_ARG",
        "EXPLICIT_NULL",
        "HOST_NAME",
        "INSIDE",
        "LIST_HOST",
        "LIST_NULL",
        "LIST_QUOTED_NULL",
        "LIST_SECRET",
        "NESTED",
        "NULL_FORM",
    ]);
});

test("ignores nested values and extension blocks, and reads quotes as YAML does", () => {
    const { hostNames, services } = parseComposeEnvironment(
        [
            "services:",
            "    api:",
            "        x-meta:",
            "            environment:",
            "                EXTENSION: 1",
            "        environment:",
            "            TEXT: |",
            "                NESTED: 7",
            "                - LISTED",
            "            LABEL: don't # ${COMMENTED}",
            '            ESCAPED: "word\\" # ${USED}"',
            "            LAST: 1",
        ].join("\n"),
    );

    assert.deepEqual(
        [...services.get("api").environment.keys()],
        ["TEXT", "LABEL", "ESCAPED", "LAST"],
    );
    assert.deepEqual([...hostNames], ["USED"]);
});

const ALL_BACKEND_CONTAINERS = [
    "docker-compose.aio.yml:soundspan",
    "docker-compose.yml:backend",
    "docker-compose.yml:backend-worker",
];

function composeFixture({ aio, backend, worker }) {
    return {
        "docker-compose.aio.yml": `services:\n  soundspan:\n    environment:\n${aio}`,
        "docker-compose.yml": `services:\n  backend:\n    environment:\n${backend}  backend-worker:\n    environment:\n${worker}`,
    };
}

test("accepts a variable that reaches every container that reads it", () => {
    const root = createFixture({
        ".env.example": "# FORWARDED=1\n",
        "backend/src/config.ts": "process.env.FORWARDED;",
        "docs/ENVIRONMENT_VARIABLES.md": "| `FORWARDED`\n",
        ...composeFixture({
            aio: "      - FORWARDED\n",
            backend: "      FORWARDED:\n",
            worker: "      FORWARDED: ${FORWARDED:-1}\n",
        }),
    });

    try {
        assert.deepEqual(findEnvDocGaps(root), []);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("rejects a variable that only comments and .env.example mention", () => {
    const root = createFixture({
        ".env.example": "MENTIONED=1\n",
        "backend/src/config.ts": "process.env.MENTIONED;",
        "docs/ENVIRONMENT_VARIABLES.md": "| `MENTIONED`\n",
        ...composeFixture({
            aio: "      # - MENTIONED\n      - OTHER=1 # MENTIONED=1\n",
            backend: "      # MENTIONED: ${MENTIONED}\n",
            worker: "      # MENTIONED:\n",
        }),
    });

    try {
        assert.deepEqual(findEnvDocGaps(root), [
            {
                locations: ["backend/src/config.ts:1"],
                missingSurfaces: ALL_BACKEND_CONTAINERS,
                name: "MENTIONED",
            },
            {
                locations: [".env.example:1"],
                missingSurfaces: ["Compose host variables"],
                name: "MENTIONED",
            },
        ]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("reports the one container and the documentation that a variable misses", () => {
    const root = createFixture({
        ".env.example": "",
        "backend/src/config.ts":
            "process.env.API_ONLY;\nprocess.env.UNDOCUMENTED;",
        "docs/ENVIRONMENT_VARIABLES.md":
            "| `API_ONLY` | `backend` | See `UNDOCUMENTED` |\n",
        ...composeFixture({
            aio: "      - API_ONLY\n      - UNDOCUMENTED\n",
            backend: "      API_ONLY:\n      UNDOCUMENTED:\n",
            worker: "      UNDOCUMENTED:\n",
        }),
    });

    try {
        assert.deepEqual(findEnvDocGaps(root), [
            {
                locations: ["backend/src/config.ts:1"],
                missingSurfaces: ["docker-compose.yml:backend-worker"],
                name: "API_ONLY",
            },
            {
                locations: ["backend/src/config.ts:2"],
                missingSurfaces: ["docs/ENVIRONMENT_VARIABLES.md"],
                name: "UNDOCUMENTED",
            },
        ]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("tells a fixed value and a wrong host variable from a missing one", () => {
    const root = createFixture({
        ".env.example": "# RETENTION=90\n",
        "backend/src/config.ts": "process.env.RETENTION;",
        "docs/ENVIRONMENT_VARIABLES.md": "| `RETENTION`\n",
        ...composeFixture({
            aio: "      - RETENTION\n",
            backend: "      RETENTION: 90\n",
            worker: "      RETENTION: ${OTHER_RETENTION:-90}\n",
        }),
    });

    try {
        assert.deepEqual(
            findEnvDocGaps(root).map((gap) => gap.missingSurfaces),
            [
                [
                    "docker-compose.yml:backend (fixed)",
                    "docker-compose.yml:backend-worker (set from OTHER_RETENTION)",
                ],
            ],
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("requires a browser setting as a build argument, not at run time", () => {
    const compose = (block) => `services:\n  frontend:\n${block}  soundspan:\n`;
    const files = {
        ".env.example": "",
        "docs/ENVIRONMENT_VARIABLES.md": "| `NEXT_PUBLIC_FLAG`\n",
        "docker-compose.aio.yml":
            "services:\n  soundspan:\n    build:\n      args:\n        NEXT_PUBLIC_FLAG:\n",
        "frontend/lib/socket.ts": "process.env.NEXT_PUBLIC_FLAG;",
    };
    const runtime = createFixture({
        ...files,
        "docker-compose.yml": compose(
            "    environment:\n      NEXT_PUBLIC_FLAG:\n",
        ),
    });
    const build = createFixture({
        ...files,
        "docker-compose.yml": compose(
            "    build:\n      args:\n        NEXT_PUBLIC_FLAG:\n",
        ),
    });

    try {
        assert.deepEqual(
            findEnvDocGaps(runtime).map((gap) => gap.missingSurfaces),
            [["docker-compose.yml:frontend"]],
        );
        assert.deepEqual(findEnvDocGaps(build), []);
    } finally {
        fs.rmSync(runtime, { recursive: true, force: true });
        fs.rmSync(build, { recursive: true, force: true });
    }
});

test("accepts a renamed host variable only for its own container", () => {
    const root = createFixture({
        ".env.example": "# AUDIO_ANALYSIS_WORKERS=2\n",
        "docs/ENVIRONMENT_VARIABLES.md":
            "| `AUDIO_ANALYSIS_WORKERS` | sets `audio-analyzer:NUM_WORKERS` |\n| `MODEL_IDLE_TIMEOUT` |\n",
        "docker-compose.yml":
            "services:\n  audio-analyzer:\n    environment:\n      NUM_WORKERS: ${AUDIO_ANALYSIS_WORKERS:-2}\n      MODEL_IDLE_TIMEOUT: ${OTHER_IDLE_TIMEOUT:-300}\n",
        "docker-compose.aio.yml":
            "services:\n  soundspan:\n    environment:\n      - NUM_WORKERS\n      - MODEL_IDLE_TIMEOUT\n",
        "services/audio-analyzer/analyzer.py":
            'env_int("NUM_WORKERS", 2)\nenv_int("MODEL_IDLE_TIMEOUT", 300)',
    });

    try {
        assert.deepEqual(findEnvDocGaps(root), [
            {
                locations: ["services/audio-analyzer/analyzer.py:2"],
                missingSurfaces: [
                    "docker-compose.yml:audio-analyzer (set from OTHER_IDLE_TIMEOUT)",
                ],
                name: "MODEL_IDLE_TIMEOUT",
            },
        ]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("rejects an .env.example name that Compose sets from another variable", () => {
    const root = createFixture({
        ".env.example": "# WORKERS=2\n# HOST_WORKERS=2\n",
        "docs/ENVIRONMENT_VARIABLES.md": "",
        "docker-compose.yml":
            "services:\n  api:\n    environment:\n      WORKERS: ${HOST_WORKERS:-2}\n",
        "docker-compose.aio.yml": "services:\n",
    });

    try {
        assert.deepEqual(findEnvDocGaps(root), [
            {
                locations: [".env.example:1"],
                missingSurfaces: ["Compose host variables"],
                name: "WORKERS",
            },
        ]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("an exception covers only its own variable and container", () => {
    const gap = (name, ...missingSurfaces) => ({
        locations: ["backend/src/config.ts:7"],
        missingSurfaces,
        name,
    });
    const exceptions = [
        { names: ["KNOWN"], reason: "API only", surfaces: ["worker"] },
        { names: ["FIXED"], reason: "Old gap", surfaces: ["worker"] },
    ];

    assert.deepEqual(
        analyzeEnvDocs([gap("KNOWN", "worker")], exceptions.slice(0, 1)),
        { exceptionCount: 1, newGaps: [], ok: true, unusedExceptions: [] },
    );
    assert.deepEqual(
        analyzeEnvDocs(
            [gap("KNOWN", "docs", "worker"), gap("NEW", "worker")],
            exceptions,
        ),
        {
            exceptionCount: 2,
            newGaps: [gap("KNOWN", "docs"), gap("NEW", "worker")],
            ok: false,
            unusedExceptions: ["FIXED @ worker"],
        },
    );
});

test("every exception needs a reason", () => {
    assert.throws(
        () =>
            analyzeEnvDocs(
                [],
                [{ names: ["A"], reason: " ", surfaces: ["x"] }],
            ),
        /Exception for A has no reason/,
    );
    assert.doesNotThrow(() => analyzeEnvDocs([], EXCEPTIONS));
});

test("formats an actionable failure and names unused exceptions", () => {
    const result = {
        exceptionCount: 1,
        newGaps: [
            {
                locations: ["backend/src/config.ts:7"],
                missingSurfaces: ["docs/ENVIRONMENT_VARIABLES.md"],
                name: "NEW_GAP",
            },
        ],
        ok: false,
        unusedExceptions: ["FIXED @ worker"],
    };

    assert.deepEqual(formatEnvDocsReport(result, 4), {
        stderr: [
            "Environment-variable documentation guardrail failed:",
            "NEW_GAP: read at backend/src/config.ts:7; not settable in docs/ENVIRONMENT_VARIABLES.md",
        ],
        stdout: ["Exceptions without a gap, to remove:", "FIXED @ worker"],
    });
});
