import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseComposeEnvironment } from "./compose-environment.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const modelMirrorDirectory = "services/audio-analyzer/models";
const essentiaWheelDirectory = "services/audio-analyzer/essentia-arm64";
const dockerfilePaths = [
    "Dockerfile",
    "backend/Dockerfile",
    "frontend/Dockerfile",
    "services/audio-analyzer/Dockerfile",
    "services/tidal-streamer/Dockerfile",
    "services/ytmusic-streamer/Dockerfile",
    "services/vibe-provider-dclap/Dockerfile",
    `${modelMirrorDirectory}/Dockerfile`,
    `${essentiaWheelDirectory}/Dockerfile`,
];

const serviceDockerfilePaths = [
    "Dockerfile",
    ...fs
        .readdirSync(path.join(repoRoot, "services"), { withFileTypes: true })
        .filter(
            (entry) =>
                entry.isDirectory() &&
                fs.existsSync(
                    path.join(repoRoot, "services", entry.name, "Dockerfile"),
                ),
        )
        .map((entry) => `services/${entry.name}/Dockerfile`)
        .sort(),
];

// Keys use "Dockerfile path:Python source path". Add only documented cases
// where a top-level sidecar module must intentionally remain outside an image.
const pythonSidecarCopyExclusions = new Set();

const chartComponentDockerfiles = new Map([
    ["aio", "Dockerfile"],
    ["backend", "backend/Dockerfile"],
    ["backendWorker", "backend/Dockerfile"],
    ["frontend", "frontend/Dockerfile"],
    ["tidalSidecar", "services/tidal-streamer/Dockerfile"],
    ["ytmusicStreamer", "services/ytmusic-streamer/Dockerfile"],
    ["audioAnalyzer", "services/audio-analyzer/Dockerfile"],
]);

// Local directories that image-builds.yml, Compose and Bake pass as named contexts.
// The publishing procedure of the Essentia wheel image passes "wheel".
const namedBuildContexts = new Set(["media-metadata-contract", "wheel"]);

const binaryPackageProviders = new Map([["pgrep", "procps"]]);

// These assumptions are deliberately narrow. The chart's repo-built Python and
// Node images use the official Debian slim families, which provide /bin/sh and
// their named language executables. Add a binary only when the base contract is
// documented; distro utilities such as pgrep must be installed explicitly.
const baseImageFamilyBinaries = [
    {
        pattern: /^python:[^@]+-slim@sha256:/,
        binaries: new Set(["python", "python3", "sh"]),
    },
    {
        pattern: /^node:[^@]+-slim@sha256:/,
        binaries: new Set(["node", "sh"]),
    },
];

const probeNames = ["livenessProbe", "readinessProbe"];
const npmToolchainRemovalPattern =
    /rm -rf\s+\/usr\/local\/lib\/node_modules\s+\/usr\/local\/bin\/npm\s+\/usr\/local\/bin\/npx\s+\/usr\/local\/bin\/corepack\b/;

function readRepoFile(relativePath) {
    return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function fromImageReferences(dockerfile) {
    const references = [];
    for (const line of dockerfile.split(/\r?\n/)) {
        const match = line.match(/^\s*FROM\s+(\S+)/i);
        if (match) {
            references.push(match[1]);
        }
    }
    return references;
}

function joinContinuations(dockerfile) {
    return dockerfile.replace(/\\\r?\n\s*/g, " ");
}

function copyFromImageReferences(dockerfile) {
    const stages = new Set(
        dockerfileStages(dockerfile).flatMap((stage, index) => [
            stage.name,
            String(index),
        ]),
    );
    return [
        ...joinContinuations(dockerfile).matchAll(
            /^\s*COPY\s+(?:--\S+\s+)*?--from=(\S+)/gim,
        ),
    ]
        .map((match) => match[1])
        .filter(
            (reference) =>
                !stages.has(reference) && !namedBuildContexts.has(reference),
        );
}

function modelMirrorDownloads(dockerfile) {
    return joinContinuations(dockerfile)
        .split(/\r?\n/)
        .filter((line) => /^\s*ADD\s/i.test(line) && line.includes(".pb"))
        .map((line) => {
            const digest = line.match(
                /--checksum=sha256:([0-9a-f]{64})\s/,
            )?.[1];
            const file = line.match(/https:\/\/\S+\/([^/\s]+\.pb)\s/)?.[1];
            return `${digest ?? "no checksum"}  ${file ?? line}`;
        });
}

function isExternalImage(reference) {
    return /[:@/]/.test(reference);
}

function relativeImportFiles(configPath) {
    const config = readRepoFile(configPath);
    const configDirectory = path.posix.dirname(configPath);
    const importPattern =
        /(?:\bfrom\s+|\brequire\s*\(\s*|\bimport\s*\(\s*)["'](\.[^"']+)["']/g;
    const imports = [...config.matchAll(importPattern)].map(
        (match) => match[1],
    );

    return imports.map((importPath) => {
        const unresolvedPath = path.posix.join(configDirectory, importPath);
        const candidates = [
            unresolvedPath,
            `${unresolvedPath}.js`,
            `${unresolvedPath}.ts`,
        ];
        const resolvedPath = candidates.find((candidate) =>
            fs.existsSync(path.join(repoRoot, candidate)),
        );
        assert.ok(resolvedPath, `${configPath}: cannot resolve ${importPath}`);
        return resolvedPath;
    });
}

function dockerfileStages(dockerfile) {
    return dockerfile
        .split(/(?=^FROM )/gim)
        .filter((stage) => /^FROM /i.test(stage))
        .map((text, index) => {
            const header = text.split(/\r?\n/, 1)[0];
            const match = header.match(/^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i);
            assert.ok(match, `invalid Dockerfile stage header: ${header}`);
            return {
                base: match[1],
                name: match[2] ?? `stage-${index + 1}`,
                text,
            };
        });
}

function execProbeReference(component, probeName) {
    const probe = component.text.match(
        new RegExp(
            `^  ${probeName}:\\s*$([\\s\\S]*?)(?=^  [A-Za-z][A-Za-z0-9]*:|(?![\\s\\S]))`,
            "m",
        ),
    )?.[1];
    if (!probe || !/^    exec:\s*$/m.test(probe)) return [];

    const command = probe.match(/^\s{6}command:\s*(\[.*\])\s*$/m);
    assert.ok(
        command,
        `charts/soundspan/values.yaml: ${component.name}.${probeName} exec command must use an inline argv array`,
    );
    const argv = JSON.parse(command[1]);
    return [
        {
            component: component.name,
            probeName,
            argv,
            binary: path.posix.basename(argv[0]),
        },
    ];
}

function execProbeReferences(values) {
    return values
        .split(/(?=^[A-Za-z][A-Za-z0-9]*:\s*$)/gm)
        .map((text) => ({
            name: text.match(/^([A-Za-z][A-Za-z0-9]*):\s*$/m)?.[1],
            text,
        }))
        .filter(
            (component) =>
                component.name && /^  image:\s*$/m.test(component.text),
        )
        .flatMap((component) =>
            probeNames.flatMap((probeName) =>
                execProbeReference(component, probeName),
            ),
        );
}

function dockerfileInstallsPackage(dockerfile, packageName) {
    // Intentional string heuristic: the provider name must occur in the same
    // RUN instruction as a recognized system package-manager install command.
    const packagePattern = new RegExp(
        `(?:^|\\s)${packageName.replaceAll("-", "\\-")}(?:[=\\s\\\\]|$)`,
    );
    return dockerfile
        .split(/(?=^[A-Z][A-Z0-9]*\s)/gm)
        .some(
            (instruction) =>
                /^RUN\s/i.test(instruction) &&
                /\b(?:apt-get\s+install|apk\s+add|dnf\s+install|yum\s+install)\b/i.test(
                    instruction,
                ) &&
                packagePattern.test(instruction),
        );
}

function dockerfileProvesBinary(relativePath, binary) {
    return runtimeStageProvesBinary(readRepoFile(relativePath), binary);
}

function runtimeStageProvesBinary(dockerfile, binary) {
    // Only the last stage reaches the image. A package that an earlier stage
    // installs is not available at runtime.
    const runtimeStage = dockerfileStages(dockerfile).at(-1);
    const packageName = binaryPackageProviders.get(binary);
    if (
        packageName &&
        dockerfileInstallsPackage(runtimeStage.text, packageName)
    ) {
        return true;
    }

    return baseImageFamilyBinaries.some(
        (family) =>
            family.pattern.test(runtimeStage.base) &&
            family.binaries.has(binary),
    );
}

function componentDockerfile(componentName) {
    const relativePath = chartComponentDockerfiles.get(componentName);
    assert.ok(
        relativePath,
        `charts/soundspan/values.yaml: ${componentName} exec probes need a Dockerfile mapping`,
    );
    return relativePath;
}

function dockerCopySources(stage) {
    return stage
        .replace(/\\\r?\n\s*/g, " ")
        .split(/\r?\n/)
        .flatMap((line) => {
            const match = line.match(/^\s*COPY\s+(.+)$/i);
            if (!match) return [];
            const tokens = match[1].trim().split(/\s+/);
            const operands = tokens.filter((token) => !token.startsWith("--"));
            return operands.slice(0, -1);
        });
}

function copiedPythonSidecarDirectories(sources) {
    return [
        ...new Set(
            sources.flatMap((source) => {
                const normalizedSource = path.posix.normalize(source);
                const match = normalizedSource.match(
                    /^services\/([^/]+)\/(?:[^/]+\.py|\*\.py)$/,
                );
                return match ? [match[1]] : [];
            }),
        ),
    ].sort();
}

function topLevelPythonFiles(serviceDirectory) {
    const relativeDirectory = `services/${serviceDirectory}`;
    return fs
        .readdirSync(path.join(repoRoot, relativeDirectory), {
            withFileTypes: true,
        })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".py"))
        .map((entry) => `${relativeDirectory}/${entry.name}`)
        .sort();
}

function sourceCopiesPythonFile(source, relativePath) {
    const normalizedSource = path.posix.normalize(source);
    const normalizedPath = path.posix.normalize(relativePath);
    return (
        normalizedSource === normalizedPath ||
        normalizedSource === `${path.posix.dirname(normalizedPath)}/*.py`
    );
}

function sourceCopiesFile(source, relativePath) {
    const normalizedSource = path.posix.normalize(source.replaceAll('"', ""));
    const normalizedPath = path.posix.normalize(relativePath);
    return (
        path.posix.basename(normalizedSource) ===
            path.posix.basename(normalizedPath) ||
        normalizedSource === "." ||
        normalizedPath.startsWith(`${normalizedSource}/`)
    );
}

function stageRunsPrisma(stage) {
    const commands = stage
        .split(/\r?\n/)
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n");
    return /(?:^|\s)\.\/node_modules\/\.bin\/prisma\s+(?:generate|migrate)\b/i.test(
        commands,
    );
}

function runtimeCommandLinesAfterToolchainRemoval(stage) {
    const removalIndex = stage.search(npmToolchainRemovalPattern);
    assert.notEqual(
        removalIndex,
        -1,
        "runtime stage must remove npm toolchain",
    );

    return stage
        .slice(removalIndex)
        .split(/\r?\n/)
        .filter((line) => /^\s*(?:CMD|ENTRYPOINT)\b|^\s*command=/i.test(line))
        .join("\n");
}

function effectiveStageCopies(stages) {
    const copiesByStage = new Map();
    return stages.map((stage) => {
        const inheritedCopies = copiesByStage.get(stage.base) ?? [];
        const copies = [...inheritedCopies, ...dockerCopySources(stage.text)];
        copiesByStage.set(stage.name, copies);
        return { ...stage, copies };
    });
}

function composeConfig(
    postgresPassword,
    profiles = ["*"],
    environmentOverrides = {},
    relativePath = "docker-compose.yml",
) {
    const environment = {
        ...process.env,
        INTERNAL_API_SECRET: "test-internal-secret",
        SESSION_SECRET: "test-session-secret",
        SETTINGS_ENCRYPTION_KEY: "test-settings-key",
        ...environmentOverrides,
    };
    delete environment.DATABASE_URL;
    if (postgresPassword === undefined) {
        delete environment.POSTGRES_PASSWORD;
    } else {
        environment.POSTGRES_PASSWORD = postgresPassword;
    }
    if (!("SCAN_FILE_CONCURRENCY" in environmentOverrides)) {
        delete environment.SCAN_FILE_CONCURRENCY;
    }

    const profileArgs = profiles.flatMap((profile) => ["--profile", profile]);
    const args = [
        "compose",
        "--env-file",
        os.devNull,
        ...profileArgs,
        "-f",
        path.join(repoRoot, relativePath),
        "config",
        "--format",
        "json",
    ];

    return childProcess.spawnSync("docker", args, {
        cwd: repoRoot,
        encoding: "utf8",
        env: environment,
        timeout: 15_000,
    });
}

function composeServiceBlock(compose, serviceName) {
    const lines = compose.split(/\r?\n/);
    const startIndex = lines.findIndex(
        (line) => line.trimStart() === `${serviceName}:`,
    );
    assert.notEqual(
        startIndex,
        -1,
        `docker-compose.yml: ${serviceName} service must exist`,
    );

    const indentation = lines[startIndex].match(/^\s*/)[0];
    const endOffset = lines
        .slice(startIndex + 1)
        .findIndex(
            (line) =>
                line.startsWith(indentation) &&
                /^[A-Za-z0-9_-]+:\s*$/.test(line.slice(indentation.length)),
        );
    const endIndex =
        endOffset === -1 ? lines.length : startIndex + endOffset + 1;
    return lines.slice(startIndex, endIndex).join("\n");
}

function requiredSecretSubstitution(serviceBlock, serviceName, secretName) {
    const pattern = new RegExp(
        `^\\s*${secretName}:\\s*"?(\\$\\{${secretName}:\\?[^}\\r\\n]*\\})"?\\s*$`,
        "m",
    );
    const match = serviceBlock.match(pattern);
    assert.ok(
        match,
        `docker-compose.yml: ${serviceName} must require ${secretName} with \${${secretName}:?...}`,
    );
    return match[1];
}

function runPostgresEntrypoint(postgres, postgresPassword, executablePath) {
    const entrypoint = postgres.entrypoint.map((argument) =>
        argument.replaceAll("$$", "$"),
    );
    return childProcess.spawnSync(
        entrypoint[0],
        // Compose drops the image's default command when a service sets an
        // entrypoint, so only the command from the Compose file counts.
        [...entrypoint.slice(1), ...(postgres.command ?? [])],
        {
            encoding: "utf8",
            env: {
                ...process.env,
                PATH: `${executablePath}${path.delimiter}${process.env.PATH}`,
                POSTGRES_PASSWORD: postgresPassword,
            },
        },
    );
}

function createEntrypointFixture(t) {
    const fixtureDirectory = fs.mkdtempSync(
        path.join(os.tmpdir(), "soundspan-compose-entrypoint-"),
    );
    t.after(() =>
        fs.rmSync(fixtureDirectory, { recursive: true, force: true }),
    );
    fs.writeFileSync(
        path.join(fixtureDirectory, "docker-entrypoint.sh"),
        '#!/bin/sh\necho "$@"\n',
        { mode: 0o700 },
    );
    return fixtureDirectory;
}

test("1. Dockerfile external images are pinned by digest", () => {
    for (const relativePath of dockerfilePaths) {
        const dockerfile = readRepoFile(relativePath);
        const references = [
            ...fromImageReferences(dockerfile).filter(isExternalImage),
            ...copyFromImageReferences(dockerfile),
        ];
        for (const reference of references) {
            assert.match(
                reference,
                /@sha256:[0-9a-f]{64}$/,
                `${relativePath}: external image ${reference} must end in a sha256 digest`,
            );
        }
    }
});

test("1a. image reference parsing finds every external COPY source", () => {
    const dockerfile = [
        "FROM node:24-slim AS build",
        "FROM node:24-slim",
        "COPY --from=build /a /a",
        "COPY --from=0 /b /b",
        "COPY --from=nginx /c /c",
        "COPY --link \\",
        "    --from=ghcr.io/example/tool:1 /d /d",
    ].join("\n");

    assert.deepEqual(copyFromImageReferences(dockerfile), [
        "nginx",
        "ghcr.io/example/tool:1",
    ]);
});

test("2. backend api-runtime uses compiled output without raw TypeScript", () => {
    const relativePath = "backend/Dockerfile";
    const dockerfile = readRepoFile(relativePath);
    const stages = dockerfile.split(/(?=^FROM )/gim);
    const apiRuntime = stages.find((stage) =>
        /^FROM .*\bAS\s+api-runtime\b/im.test(stage),
    );

    assert.ok(apiRuntime, `${relativePath}: api-runtime stage must exist`);
    assert.doesNotMatch(
        apiRuntime,
        /tsx/i,
        `${relativePath}: api-runtime stage must not contain tsx`,
    );
    assert.match(
        apiRuntime,
        /dist\/index\.js/,
        `${relativePath}: api-runtime stage must run dist/index.js`,
    );
    assert.doesNotMatch(
        apiRuntime,
        /COPY\s+src\s+\.\/src/,
        `${relativePath}: api-runtime stage must not copy raw TypeScript source`,
    );
});

test("3. frontend runtime uses the base node image UID 1000 user", () => {
    const relativePath = "frontend/Dockerfile";
    const dockerfile = readRepoFile(relativePath);

    assert.ok(
        !dockerfile.includes("1001"),
        `${relativePath}: must not contain UID or GID 1001`,
    );
    // The base image's `node` user is UID 1000; the numeric form lets
    // Kubernetes verify runAsNonRoot without resolving a user name.
    assert.match(
        dockerfile,
        /^\s*USER\s+(?:node|1000)\s*$/im,
        `${relativePath}: runtime must end as USER node (UID 1000)`,
    );
});

test("4. ytmusic-streamer has no world-writable token directory", () => {
    const relativePath = "services/ytmusic-streamer/Dockerfile";
    const dockerfile = readRepoFile(relativePath);

    assert.ok(
        !dockerfile.includes("chmod 777"),
        `${relativePath}: must not contain chmod 777`,
    );
});

test("4a. root Docker context excludes Python bytecode caches", () => {
    const dockerignore = readRepoFile(".dockerignore");

    assert.match(
        dockerignore,
        /^\*\*\/__pycache__\s*$/m,
        ".dockerignore: host Python cache directories must not enter image contexts",
    );
});

test("5. docker-compose.yml infra images are pinned by digest", () => {
    const relativePath = "docker-compose.yml";
    const lines = readRepoFile(relativePath).split(/\r?\n/);
    const postgresLine = lines.find((line) =>
        /image:\s*pgvector\/pgvector/.test(line),
    );
    const redisLine = lines.find((line) => /image:\s*redis:/.test(line));

    assert.ok(
        postgresLine?.includes("@sha256:"),
        `${relativePath}: pgvector image must contain @sha256:`,
    );
    assert.ok(
        redisLine?.includes("@sha256:"),
        `${relativePath}: redis image must contain @sha256:`,
    );
});

test("6. docker-bake.json inline infra images are pinned by digest", () => {
    const relativePath = "docker-bake.json";
    const inlineInfraLines = readRepoFile(relativePath)
        .split(/\r?\n/)
        .filter(
            (line) =>
                line.includes('"dockerfile-inline"') &&
                /pgvector\/pgvector|redis:/.test(line),
        );

    for (const line of inlineInfraLines) {
        assert.ok(
            line.includes("@sha256:"),
            `${relativePath}: inline infra FROM must contain @sha256: (${line.trim()})`,
        );
    }
});

test("7. split-stack compose refuses a missing or empty PostgreSQL password", () => {
    const missingResult = composeConfig(undefined);
    const emptyResult = composeConfig("");

    assert.notEqual(missingResult.status, 0);
    assert.match(missingResult.stderr, /POSTGRES_PASSWORD is required/);
    assert.notEqual(emptyResult.status, 0);
    assert.match(emptyResult.stderr, /POSTGRES_PASSWORD is required/);
});

test("8. split-stack compose passes PostgreSQL components to database consumers", () => {
    const password = "test@:/?#% password 雪";
    const result = composeConfig(password);

    assert.equal(result.status, 0, result.stderr);
    const services = JSON.parse(result.stdout).services;
    const databaseConsumers = ["backend", "backend-worker", "audio-analyzer"];

    for (const serviceName of databaseConsumers) {
        const environment = services[serviceName].environment;
        assert.equal(environment.DATABASE_URL, "");
        assert.equal(environment.POSTGRES_HOST, "postgres");
        assert.equal(environment.POSTGRES_PORT, "5432");
        assert.equal(environment.POSTGRES_USER, "soundspan");
        assert.equal(environment.POSTGRES_PASSWORD, password);
        assert.equal(environment.POSTGRES_DB, "soundspan");
    }
    assert.equal(services.postgres.environment.POSTGRES_PASSWORD, password);
});

test("8a. split-stack compose defaults to the DCLAP vibe provider", () => {
    const defaultResult = composeConfig("test-password", []);
    const workerResult = composeConfig("test-password", ["worker"]);
    const customPortResult = composeConfig("test-password", [], {
        DCLAP_HTTP_PORT: "8192",
    });

    assert.equal(defaultResult.status, 0, defaultResult.stderr);
    assert.equal(workerResult.status, 0, workerResult.stderr);
    assert.equal(customPortResult.status, 0, customPortResult.stderr);

    const defaultServices = JSON.parse(defaultResult.stdout).services;
    const workerServices = JSON.parse(workerResult.stdout).services;
    const customPortServices = JSON.parse(customPortResult.stdout).services;
    const providerUrl = "http://vibe-provider-dclap:8092";

    assert.equal(defaultServices["audio-analyzer-clap"], undefined);
    assert.ok(defaultServices["vibe-provider-dclap"]);
    assert.equal(
        defaultServices.backend.environment.VIBE_PROVIDER_URL,
        providerUrl,
    );
    assert.equal(
        workerServices["backend-worker"].environment.VIBE_PROVIDER_URL,
        providerUrl,
    );
    assert.equal(
        customPortServices.backend.environment.VIBE_PROVIDER_URL,
        "http://vibe-provider-dclap:8192",
    );
});

test("8b. compose forwards scan file concurrency defaults and overrides", () => {
    const splitDefault = composeConfig("test-password");
    const splitOverride = composeConfig("test-password", ["*"], {
        SCAN_FILE_CONCURRENCY: "7",
    });
    const aioDefault = composeConfig("", [], {}, "docker-compose.aio.yml");
    const aioOverride = composeConfig(
        "",
        [],
        { SCAN_FILE_CONCURRENCY: "7" },
        "docker-compose.aio.yml",
    );

    for (const result of [
        splitDefault,
        splitOverride,
        aioDefault,
        aioOverride,
    ]) {
        assert.equal(result.status, 0, result.stderr);
    }

    const splitDefaultServices = JSON.parse(splitDefault.stdout).services;
    const splitOverrideServices = JSON.parse(splitOverride.stdout).services;
    for (const serviceName of ["backend", "backend-worker"]) {
        assert.equal(
            splitDefaultServices[serviceName].environment.SCAN_FILE_CONCURRENCY,
            "3",
        );
        assert.equal(
            splitOverrideServices[serviceName].environment
                .SCAN_FILE_CONCURRENCY,
            "7",
        );
    }

    assert.equal(
        JSON.parse(aioDefault.stdout).services.soundspan.environment
            .SCAN_FILE_CONCURRENCY,
        "3",
    );
    assert.equal(
        JSON.parse(aioOverride.stdout).services.soundspan.environment
            .SCAN_FILE_CONCURRENCY,
        "7",
    );
});

function assertPoolSettings(file, service) {
    const overrides = { DATABASE_POOL_SIZE: "9", DATABASE_POOL_TIMEOUT: "17" };
    const defaults = composeConfig(
        "test-password",
        ["*"],
        {
            DATABASE_POOL_SIZE: undefined,
            DATABASE_POOL_TIMEOUT: undefined,
        },
        file,
    );
    const custom = composeConfig("test-password", ["*"], overrides, file);
    assert.equal(defaults.status, 0, defaults.stderr);
    assert.equal(custom.status, 0, custom.stderr);
    const original = JSON.parse(defaults.stdout).services[service].environment;
    const changed = JSON.parse(custom.stdout).services[service].environment;
    assert.equal(original.DATABASE_POOL_SIZE ?? "", "");
    assert.equal(original.DATABASE_POOL_TIMEOUT ?? "", "");
    assert.equal(changed.DATABASE_POOL_SIZE, overrides.DATABASE_POOL_SIZE);
    assert.equal(
        changed.DATABASE_POOL_TIMEOUT,
        overrides.DATABASE_POOL_TIMEOUT,
    );
}

test("8c. compose forwards per-process pool overrides to the combined runtime", () => {
    assertPoolSettings("docker-compose.aio.yml", "soundspan");
});

test("8d. compose forwards per-process pool overrides to the backend", () => {
    assertPoolSettings("docker-compose.yml", "backend");
});

test("8e. compose forwards per-process pool overrides to the dedicated worker", () => {
    assertPoolSettings("docker-compose.yml", "backend-worker");
});

test("8f. split-stack compose runs app services as the configured UID and GID", () => {
    const defaults = composeConfig("test-password", ["*"], {
        SOUNDSPAN_UID: "",
        SOUNDSPAN_GID: "",
    });
    const custom = composeConfig("test-password", ["*"], {
        SOUNDSPAN_UID: "1500",
        SOUNDSPAN_GID: "1600",
    });

    for (const [result, uid, gid] of [
        [defaults, "1000", "1000"],
        [custom, "1500", "1600"],
    ]) {
        assert.equal(result.status, 0, result.stderr);
        const services = JSON.parse(result.stdout).services;
        for (const serviceName of [
            "backend",
            "backend-worker",
            "frontend",
            "tidal-streamer",
            "audio-analyzer",
            "vibe-provider-dclap",
        ]) {
            assert.equal(services[serviceName].user, `${uid}:${gid}`);
            // Group 0 owns the writable paths baked into the images.
            assert.deepEqual(services[serviceName].group_add, ["0"]);
        }
        // This image starts as root to repair /data, then drops privileges.
        const ytmusic = services["ytmusic-streamer"];
        assert.equal(ytmusic.user, undefined);
        assert.equal(ytmusic.environment.SOUNDSPAN_UID, uid);
        assert.equal(ytmusic.environment.SOUNDSPAN_GID, gid);
    }
});

function composeServices(file, overrides = {}) {
    const result = composeConfig("test-password", ["*"], overrides, file);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).services;
}

test("8g. compose gives the worker the sidecar addresses of the backend", () => {
    const defaults = {
        TIDAL_SIDECAR_URL: "http://tidal-streamer:8585",
        YTMUSIC_STREAMER_URL: "http://ytmusic-streamer:8586",
    };
    const custom = {
        TIDAL_SIDECAR_URL: "http://tidal.test:1",
        YTMUSIC_STREAMER_URL: "http://ytmusic.test:2",
    };
    const unset = {
        TIDAL_SIDECAR_URL: undefined,
        YTMUSIC_STREAMER_URL: undefined,
    };

    for (const [overrides, expected] of [
        [unset, defaults],
        [custom, custom],
    ]) {
        const services = composeServices("docker-compose.yml", overrides);
        for (const service of ["backend", "backend-worker"]) {
            for (const [name, address] of Object.entries(expected))
                assert.equal(services[service].environment[name], address);
        }
    }
});

test("8h. compose leaves pass-through settings unset until the host sets them", () => {
    const containers = [
        ["docker-compose.yml", "backend", "TRUST_PROXY_HOPS"],
        ["docker-compose.yml", "backend", "TRACK_REMOVAL_RETENTION_DAYS"],
        [
            "docker-compose.yml",
            "backend-worker",
            "TRACK_REMOVAL_RETENTION_DAYS",
        ],
        ["docker-compose.yml", "frontend", "PROXY_REQUEST_TIMEOUT_MS"],
        ["docker-compose.yml", "audio-analyzer", "MAX_FILE_SIZE_MB"],
        ["docker-compose.yml", "ytmusic-streamer", "YTMUSIC_SPOOL_MAX_BYTES"],
        ["docker-compose.aio.yml", "soundspan", "TRUST_PROXY_HOPS"],
        ["docker-compose.aio.yml", "soundspan", "MAX_FILE_SIZE_MB"],
    ];

    for (const [file, service, name] of containers) {
        const unset = composeServices(file, { [name]: undefined });
        const set = composeServices(file, { [name]: "7" });
        // Null means that the container does not get the variable. An empty
        // string would replace the application default or stop the service.
        assert.equal(unset[service].environment[name], null, name);
        assert.equal(set[service].environment[name], "7", name);
    }
});

test("8i. All-in-One compose resolves the DCLAP port and model idle limits", () => {
    const names = [
        "AUDIO_MODEL_IDLE_TIMEOUT",
        "DCLAP_HTTP_PORT",
        "DCLAP_ONNX_INTRA_OP_THREADS",
        "MODEL_IDLE_TIMEOUT",
        "VIBE_PROVIDER_URL",
    ];
    const unset = Object.fromEntries(names.map((name) => [name, undefined]));
    const render = (overrides) =>
        composeServices("docker-compose.aio.yml", { ...unset, ...overrides })
            .soundspan.environment;

    const defaults = render({});
    assert.equal(defaults.VIBE_PROVIDER_URL, "http://localhost:8092");
    assert.equal(defaults.MODEL_IDLE_TIMEOUT, "300");
    assert.equal(defaults.DCLAP_ONNX_INTRA_OP_THREADS, "1");

    const custom = render({
        AUDIO_MODEL_IDLE_TIMEOUT: "60",
        DCLAP_HTTP_PORT: "8192",
    });
    assert.equal(custom.VIBE_PROVIDER_URL, "http://localhost:8192");
    assert.equal(custom.DCLAP_HTTP_PORT, "8192");
    assert.equal(custom.MODEL_IDLE_TIMEOUT, "60");
    assert.equal(
        render({ AUDIO_MODEL_IDLE_TIMEOUT: "60", MODEL_IDLE_TIMEOUT: "0" })
            .MODEL_IDLE_TIMEOUT,
        "0",
    );

    const explicit = render({
        DCLAP_HTTP_PORT: "8192",
        DCLAP_ONNX_INTRA_OP_THREADS: "4",
        VIBE_PROVIDER_URL: "http://provider.test:9",
    });
    assert.equal(explicit.VIBE_PROVIDER_URL, "http://provider.test:9");
    assert.equal(explicit.DCLAP_ONNX_INTRA_OP_THREADS, "4");
});

const EXAMPLE_SECRETS = [
    "INTERNAL_API_SECRET",
    "POSTGRES_PASSWORD",
    "SESSION_SECRET",
    "SETTINGS_ENCRYPTION_KEY",
];

/** Render a stack from a copy of .env.example with its secrets filled in. */
function renderExample(t, file) {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "soundspan-env-example-"),
    );
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const envFile = path.join(directory, ".env");
    const filled = EXAMPLE_SECRETS.reduce(
        (text, name) =>
            text.replace(
                new RegExp(`^${name}=$`, "m"),
                `${name}=throwaway-value-for-tests-only-0000`,
            ),
        readRepoFile(".env.example"),
    );
    fs.writeFileSync(envFile, filled, { mode: 0o600 });
    const result = childProcess.spawnSync(
        "docker",
        [
            "compose",
            "--env-file",
            envFile,
            "-f",
            path.join(repoRoot, file),
            "--profile",
            "*",
            "config",
            "--format",
            "json",
        ],
        {
            cwd: repoRoot,
            encoding: "utf8",
            env: { HOME: process.env.HOME, PATH: process.env.PATH },
            timeout: 15_000,
        },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).services;
}

test("8j. a copy of .env.example keeps the addresses of the split stack", (t) => {
    const services = renderExample(t, "docker-compose.yml");
    for (const service of ["backend", "backend-worker", "audio-analyzer"]) {
        const { environment } = services[service];
        assert.equal(environment.DATABASE_URL, "", service);
        assert.equal(environment.POSTGRES_HOST, "postgres", service);
        assert.equal(environment.REDIS_URL, "redis://redis:6379", service);
    }
    assert.equal(
        services.backend.environment.SOUNDSPAN_CALLBACK_URL,
        "http://backend:3006",
    );
});

test("8k. a copy of .env.example keeps the All-in-One callback address", (t) => {
    const { environment } = renderExample(
        t,
        "docker-compose.aio.yml",
    ).soundspan;
    assert.equal(
        environment.SOUNDSPAN_CALLBACK_URL,
        "http://host.docker.internal:3030",
    );
    assert.equal(environment.LOG_LEVEL, null);
});

test("8l. the frontend Dockerfile accepts every build argument of compose", () => {
    const { services } = parseComposeEnvironment(
        readRepoFile("docker-compose.yml"),
    );
    const accepted = new Set(
        [...readRepoFile("frontend/Dockerfile").matchAll(/^ARG (\w+)/gm)].map(
            (match) => match[1],
        ),
    );
    const { args } = services.get("frontend");
    assert.ok(args.has("NEXT_PUBLIC_LISTEN_TOGETHER_ALLOW_POLLING"));
    assert.deepEqual(
        [...args.keys()].filter((name) => !accepted.has(name)),
        [],
    );
});

test("8m. dev setup turns the local addresses on in backend/.env", (t) => {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "soundspan-dev-setup-"),
    );
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    for (const folder of ["backend", "bin", "scripts"])
        fs.mkdirSync(path.join(directory, folder));
    for (const file of [".env.example", "scripts/dev-setup.sh"])
        fs.writeFileSync(path.join(directory, file), readRepoFile(file));
    // A failing port check stops the script before it installs packages.
    fs.writeFileSync(path.join(directory, "bin/nc"), "#!/bin/sh\nexit 1\n", {
        mode: 0o700,
    });

    const result = childProcess.spawnSync(
        "bash",
        [path.join(directory, "scripts/dev-setup.sh")],
        {
            encoding: "utf8",
            env: {
                PATH: `${path.join(directory, "bin")}${path.delimiter}${process.env.PATH}`,
            },
            timeout: 15_000,
        },
    );

    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /PostgreSQL not running/);
    const written = fs.readFileSync(
        path.join(directory, "backend/.env"),
        "utf8",
    );
    assert.match(written, /^DATABASE_URL="postgresql:.*localhost:5433/m);
    assert.match(written, /^REDIS_URL="redis:\/\/localhost:6380"$/m);
    assert.match(written, /^PORT=3007$/m);
});

test("9. compose files never interpolate PostgreSQL components into DATABASE_URL", () => {
    for (const relativePath of [
        "docker-compose.yml",
        "docker-compose.aio.yml",
    ]) {
        const compose = readRepoFile(relativePath);
        assert.doesNotMatch(
            compose,
            /^\s*-?\s*DATABASE_URL\s*[:=][^\r\n]*\$\{POSTGRES_(?:HOST|PORT|USER|PASSWORD|DB)/m,
            `${relativePath}: DATABASE_URL must not interpolate raw PostgreSQL components`,
        );
    }

    assert.match(
        readRepoFile("docker-compose.aio.yml"),
        /^\s*- POSTGRES_PASSWORD=\$\{POSTGRES_PASSWORD:-\}\s*$/m,
        "docker-compose.aio.yml: AIO must receive its separately supplied PostgreSQL password",
    );
});

test("10. split-stack worker requires its startup secrets", () => {
    const compose = readRepoFile("docker-compose.yml");
    const backendBlock = composeServiceBlock(compose, "backend");
    const workerBlock = composeServiceBlock(compose, "backend-worker");
    const requiredSecrets = [
        "SESSION_SECRET",
        "SETTINGS_ENCRYPTION_KEY",
        "INTERNAL_API_SECRET",
    ];

    for (const secret of requiredSecrets) {
        const backendSubstitution = requiredSecretSubstitution(
            backendBlock,
            "backend",
            secret,
        );
        const workerSubstitution = requiredSecretSubstitution(
            workerBlock,
            "backend-worker",
            secret,
        );
        assert.equal(
            workerSubstitution,
            backendSubstitution,
            `backend-worker must use backend's required substitution for ${secret}`,
        );
    }
});

test("11. split-stack PostgreSQL starts the server and rejects the published sentinel", (t) => {
    const configResult = composeConfig("changeme");
    assert.equal(configResult.status, 0, configResult.stderr);

    const fixtureDirectory = createEntrypointFixture(t);
    const postgres = JSON.parse(configResult.stdout).services.postgres;
    const sentinelResult = runPostgresEntrypoint(
        postgres,
        "changeme",
        fixtureDirectory,
    );
    const configuredResult = runPostgresEntrypoint(
        postgres,
        "test-explicit-postgres-password",
        fixtureDirectory,
    );

    assert.notEqual(sentinelResult.status, 0);
    assert.match(sentinelResult.stderr, /must not be changeme/);
    assert.equal(configuredResult.status, 0, configuredResult.stderr);
    assert.equal(configuredResult.stdout.trim(), "postgres");

    const customCommandResult = runPostgresEntrypoint(
        { ...postgres, command: ["postgres", "-c", "max_connections=200"] },
        "test-explicit-postgres-password",
        fixtureDirectory,
    );
    assert.equal(
        customCommandResult.stdout.trim(),
        "postgres -c max_connections=200",
    );
});

test("12. Prisma CLI stages copy relative prisma.config.ts imports", () => {
    const configPath = "backend/prisma.config.ts";
    const importedFiles = relativeImportFiles(configPath);
    const dockerfiles = [
        {
            relativePath: "Dockerfile",
            configCopyPath: configPath,
            importedCopyPaths: importedFiles,
        },
        {
            relativePath: "backend/Dockerfile",
            configCopyPath: path.posix.basename(configPath),
            importedCopyPaths: importedFiles.map((importedFile) =>
                path.posix.relative("backend", importedFile),
            ),
        },
    ];

    for (const dockerfile of dockerfiles) {
        const stages = effectiveStageCopies(
            dockerfileStages(readRepoFile(dockerfile.relativePath)),
        );
        for (const stage of stages) {
            const copiesConfig = stage.copies.some((source) =>
                sourceCopiesFile(source, dockerfile.configCopyPath),
            );
            if (!copiesConfig && !stageRunsPrisma(stage.text)) continue;

            assert.ok(
                copiesConfig,
                `${dockerfile.relativePath} ${stage.name}: Prisma CLI stage must copy ${dockerfile.configCopyPath}`,
            );
            for (const importedFile of dockerfile.importedCopyPaths) {
                assert.ok(
                    stage.copies.some((source) =>
                        sourceCopiesFile(source, importedFile),
                    ),
                    `${dockerfile.relativePath} ${stage.name}: Prisma config import ${importedFile} must be copied into the stage`,
                );
            }
        }
    }
});

test("13. Helm exec probe binaries exist in component runtime images", () => {
    const references = execProbeReferences(
        readRepoFile("charts/soundspan/values.yaml"),
    );
    assert.ok(references.length > 0, "expected at least one chart exec probe");

    for (const reference of references) {
        const relativePath = componentDockerfile(reference.component);
        const packageName = binaryPackageProviders.get(reference.binary);
        assert.ok(
            dockerfileProvesBinary(relativePath, reference.binary),
            `charts/soundspan/values.yaml: ${reference.component}.${reference.probeName} exec binary "${reference.binary}" is not proven present in ${relativePath}; install ${packageName ?? "a mapped provider package"} in the runtime image or document a base-image family assumption`,
        );
    }
});

test("14. sidecar images copy every top-level Python module", () => {
    const missingFiles = [];

    for (const relativePath of serviceDockerfilePaths) {
        const sources = dockerCopySources(readRepoFile(relativePath));
        const serviceDirectories = copiedPythonSidecarDirectories(sources);

        for (const serviceDirectory of serviceDirectories) {
            for (const pythonFile of topLevelPythonFiles(serviceDirectory)) {
                const exclusionKey = `${relativePath}:${pythonFile}`;
                if (pythonSidecarCopyExclusions.has(exclusionKey)) continue;
                if (
                    !sources.some((source) =>
                        sourceCopiesPythonFile(source, pythonFile),
                    )
                ) {
                    missingFiles.push(`${relativePath}: ${pythonFile}`);
                }
            }
        }
    }

    assert.deepEqual(
        missingFiles,
        [],
        `Dockerfile COPY instructions omit top-level sidecar modules:\n${missingFiles.join("\n")}`,
    );
});

test("15. final Node runtime stages remove npm tooling", () => {
    const backendStages = dockerfileStages(readRepoFile("backend/Dockerfile"));
    const frontendStages = dockerfileStages(
        readRepoFile("frontend/Dockerfile"),
    );
    const runtimeStages = [
        [
            "backend/Dockerfile worker-runtime",
            backendStages.find((stage) => stage.name === "worker-runtime"),
        ],
        [
            "backend/Dockerfile api-runtime",
            backendStages.find((stage) => stage.name === "api-runtime"),
        ],
        ["frontend/Dockerfile final stage", frontendStages.at(-1)],
        [
            "Dockerfile AIO stage",
            dockerfileStages(readRepoFile("Dockerfile")).at(-1),
        ],
    ];

    for (const [label, stage] of runtimeStages) {
        assert.ok(stage, `${label}: runtime stage must exist`);
        assert.match(
            stage.text,
            npmToolchainRemovalPattern,
            `${label}: npm toolchain must be removed`,
        );
        assert.doesNotMatch(
            runtimeCommandLinesAfterToolchainRemoval(stage.text),
            /\b(?:npm|npx)(?=["'\s,])/i,
            `${label}: runtime commands must not invoke npm or npx`,
        );
    }
});

test("13a. a build stage does not prove a runtime binary", () => {
    const install = "RUN apt-get install -y procps";
    const build = `FROM python:3.14-slim@sha256:0 AS build\n${install}`;

    assert.equal(
        runtimeStageProvesBinary(`${build}\nFROM scratch`, "pgrep"),
        false,
    );
    assert.equal(
        runtimeStageProvesBinary(`${build}\nFROM scratch`, "python3"),
        false,
    );
    assert.equal(
        runtimeStageProvesBinary(`FROM scratch AS a\n${build}`, "pgrep"),
        true,
    );
});

test("16. runtime images take the MusiCNN models from one verified mirror", () => {
    const consumers = ["Dockerfile", "services/audio-analyzer/Dockerfile"];
    const mirrorReferences = new Set();

    for (const relativePath of consumers) {
        const dockerfile = readRepoFile(relativePath);
        const references = copyFromImageReferences(dockerfile).filter(
            (reference) => reference.includes("/soundspan-essentia-models:"),
        );
        assert.ok(
            references.length > 0,
            `${relativePath}: must copy the models from the mirror image`,
        );
        references.forEach((reference) => mirrorReferences.add(reference));

        assert.doesNotMatch(
            dockerfile,
            /essentia\.upf\.edu/,
            `${relativePath}: builds must not depend on the upstream model host`,
        );
        assert.ok(
            dockerCopySources(dockerfile).includes(
                `${modelMirrorDirectory}/SHA256SUMS`,
            ),
            `${relativePath}: checksums must come from the repository, not the mirror`,
        );
        assert.match(
            dockerfile,
            /^RUN cd \/app\/models && sha256sum --strict -c SHA256SUMS$/m,
            `${relativePath}: must verify every model file`,
        );
    }

    assert.equal(
        mirrorReferences.size,
        1,
        "both images must use the same mirror digest",
    );
});

test("17. the model mirror downloads exactly the files in SHA256SUMS", () => {
    const expected = readRepoFile(`${modelMirrorDirectory}/SHA256SUMS`)
        .trimEnd()
        .split("\n");
    const downloads = modelMirrorDownloads(
        readRepoFile(`${modelMirrorDirectory}/Dockerfile`),
    );

    assert.deepEqual(downloads.sort(), expected.sort());
    assert.deepEqual(
        modelMirrorDownloads("ADD https://example.test/extra.pb /models/"),
        ["no checksum  extra.pb"],
        "a download without a checksum must not be skipped",
    );
});

// Runs a health command with a temporary folder in the place of /app.
function runHealthCommand(argv, scriptSource) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "health-command-"));
    try {
        if (scriptSource !== undefined) {
            fs.writeFileSync(
                path.join(directory, "heartbeat.py"),
                scriptSource,
            );
        }
        const [binary, ...args] = argv.map((argument) =>
            argument.replaceAll("/app/", `${directory}/`),
        );
        const result = childProcess.spawnSync(binary, args, {
            encoding: "utf8",
            timeout: 30_000,
        });
        assert.equal(result.error, undefined);
        return result.status;
    } finally {
        fs.rmSync(directory, { recursive: true });
    }
}

test("18. analyzer health commands report the result of the heartbeat script", () => {
    const probes = execProbeReferences(
        readRepoFile("charts/soundspan/values.yaml"),
    ).filter((reference) => reference.component === "audioAnalyzer");
    const imageCommand = readRepoFile("services/audio-analyzer/Dockerfile")
        .replace(/\\\r?\n\s*/g, " ")
        .match(/^HEALTHCHECK\s.*?\sCMD\s+(\[.*\])\s*$/m);
    assert.deepEqual(
        probes.map((probe) => probe.probeName),
        probeNames,
    );
    assert.ok(imageCommand, "the analyzer image needs an exec health command");

    const commands = [
        ...probes.map((probe) => ({
            name: probe.probeName,
            argv: probe.argv,
            // An older image has no script, and the probe must not restart it.
            passesWithoutScript: true,
        })),
        {
            name: "HEALTHCHECK",
            argv: JSON.parse(imageCommand[1]),
            passesWithoutScript: false,
        },
    ];
    for (const { name, argv, passesWithoutScript } of commands) {
        assert.equal(runHealthCommand(argv) === 0, passesWithoutScript, name);
        assert.equal(runHealthCommand(argv, "raise SystemExit(0)"), 0, name);
        assert.notEqual(runHealthCommand(argv, "raise SystemExit(1)"), 0, name);
    }
});
