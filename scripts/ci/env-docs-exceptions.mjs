/**
 * Deliberate gaps that check-env-docs.mjs accepts, each with its reason.
 *
 * A surface is the text that the check prints after "not settable in". Remove an
 * entry when the check reports it as unused.
 */

const DOCS = "docs/ENVIRONMENT_VARIABLES.md";
const HOST = "Compose host variables";
const AIO = "docker-compose.aio.yml:soundspan";
const BACKEND = "docker-compose.yml:backend";
const WORKER = "docker-compose.yml:backend-worker";
const FRONTEND = "docker-compose.yml:frontend";
const TIDAL = "docker-compose.yml:tidal-streamer";
const YTMUSIC = "docker-compose.yml:ytmusic-streamer";
const ANALYZER = "docker-compose.yml:audio-analyzer";
const DCLAP = "docker-compose.yml:vibe-provider-dclap";

/** The surface of a container where Compose sets a value of its own. */
const fixed = (container) => `${container} (fixed)`;

export const EXCEPTIONS = Object.freeze([
    {
        reason: "Compose fixes the path in the container and mounts the host folder there.",
        surfaces: [BACKEND, WORKER, TIDAL, YTMUSIC, ANALYZER, DCLAP].map(fixed),
        names: ["MUSIC_PATH"],
    },
    {
        reason: "Compose fixes the address of its own database and Redis. DATABASE_URL selects an external database.",
        surfaces: [BACKEND, WORKER, ANALYZER].map(fixed),
        names: ["POSTGRES_HOST", "POSTGRES_PORT", "REDIS_URL"],
    },
    {
        reason: "Compose fixes the port that it publishes and the folder that it mounts as a volume.",
        surfaces: [BACKEND].map(fixed),
        names: ["PORT", "TRANSCODE_CACHE_PATH"],
    },
    {
        reason: "Compose fixes the folder that it mounts as a volume.",
        surfaces: [TIDAL].map(fixed),
        names: ["TIDDL_PATH"],
    },
    {
        reason: "Compose fixes the folder that it mounts as a volume.",
        surfaces: [YTMUSIC].map(fixed),
        names: ["DATA_PATH"],
    },
    {
        reason: "This service is always the worker.",
        surfaces: [WORKER].map(fixed),
        names: ["BACKEND_PROCESS_ROLE"],
    },
    {
        reason: "Only the HTTP API uses it. The dedicated worker serves no API requests, sign-ins, streams or sockets.",
        surfaces: [WORKER],
        names: [
            "ADMIN_RESET_PASSWORD",
            "ALLOWED_ORIGINS",
            "BROWSE_IMAGE_CACHE_MAX_BYTES",
            "BROWSE_IMAGE_CACHE_MAX_ENTRIES",
            "CORS_ALLOW_ALL",
            "DEBUG_WEBHOOKS",
            "DOCS_PUBLIC",
            "ENABLE_ENV_FILE_SYNC",
            "ENV_FILE_PATH",
            "JWT_SECRET",
            "LIDARR_WEBHOOK_ALLOW_UNAUTHENTICATED",
            "LISTEN_TOGETHER_ALLOW_POLLING",
            "LISTEN_TOGETHER_MUTATION_LOCK_ENABLED",
            "LISTEN_TOGETHER_MUTATION_LOCK_PREFIX",
            "LISTEN_TOGETHER_MUTATION_LOCK_RENEW_INTERVAL_MS",
            "LISTEN_TOGETHER_MUTATION_LOCK_TTL_MS",
            "LISTEN_TOGETHER_PUBLICATION_DEADLINE_MS",
            "LISTEN_TOGETHER_RECONNECT_SLO_MS",
            "LISTEN_TOGETHER_REDIS_ADAPTER_ENABLED",
            "LISTEN_TOGETHER_STATE_STORE_ENABLED",
            "LISTEN_TOGETHER_STATE_STORE_KEY_PREFIX",
            "LISTEN_TOGETHER_STATE_STORE_TTL_SECONDS",
            "LISTEN_TOGETHER_STATE_SYNC_CHANNEL",
            "LISTEN_TOGETHER_STATE_SYNC_ENABLED",
            "LOCAL_LOGIN_ENABLED",
            "LOUDNESS_TARGET_LUFS",
            "OIDC_ADMIN_GROUP",
            "OIDC_AUTO_PROVISION",
            "OIDC_CLIENT_ID",
            "OIDC_CLIENT_SECRET",
            "OIDC_EMAIL_CLAIM",
            "OIDC_ENABLED",
            "OIDC_GROUPS_CLAIM",
            "OIDC_ISSUER_URL",
            "OIDC_MANAGE_ROLES",
            "OIDC_NAME_CLAIM",
            "OIDC_PROVIDER_NAME",
            "OIDC_REDIRECT_URI",
            "OIDC_SCOPES",
            "OIDC_WEB_BASE_URL",
            "PODCAST_DEBUG",
            "PORT",
            "SECURE_COOKIES",
            "SOCKET_KEEPALIVE_DELAY_MS",
            "SOUNDSPAN_CALLBACK_URL",
            "STREAMING_TRACE_LOGS",
            "SUBSONIC_TRACE_LOGS",
            "TRANSCODE_CONCURRENCY",
            "TRANSCODE_TIMEOUT_MS",
            "TRUST_PROXY_HOPS",
            "VIBE_MAP_WORKER_MEMORY_MB",
            "YTMUSIC_REGION",
        ],
    },
    {
        reason: "The worker checks it at startup but transcodes nothing. The default path equals the one that Compose sets for the backend.",
        surfaces: [WORKER],
        names: ["TRANSCODE_CACHE_MAX_GB", "TRANSCODE_CACHE_PATH"],
    },
    {
        reason: "Only the dedicated worker process uses it.",
        surfaces: [BACKEND, AIO],
        names: [
            "WORKER_EVENT_LOOP_SAMPLE_MS",
            "WORKER_EVENT_LOOP_WARN_MS",
            "WORKER_HEALTH_PORT",
        ],
    },
    {
        reason: "The All-in-One start script fixes it for the bundled services. A host value would point them at the wrong place.",
        surfaces: [AIO],
        names: [
            "BACKEND_URL",
            "DATABASE_URL",
            "MUSIC_PATH",
            "PORT",
            "POSTGRES_DB",
            "POSTGRES_HOST",
            "POSTGRES_PORT",
            "POSTGRES_USER",
            "REDIS_URL",
            "TRANSCODE_CACHE_PATH",
        ],
    },
    {
        reason: "The All-in-One image runs one backend process, which must keep the default role. Another role would stop the workers or the API.",
        surfaces: [AIO],
        names: ["BACKEND_PROCESS_ROLE"],
    },
    {
        reason: "Works only with NODE_ENV=development, and the All-in-One image always runs in production mode.",
        surfaces: [AIO],
        names: ["LOG_QUERIES"],
    },
    {
        reason: "The All-in-One start script sets it from the matching AUDIO_* variable, which Compose forwards.",
        surfaces: [AIO],
        names: [
            "BATCH_SIZE",
            "BRPOP_TIMEOUT",
            "NUM_WORKERS",
            "THREADS_PER_WORKER",
        ],
    },
    {
        reason: "The analyzer uses it only as the default of BRPOP_TIMEOUT, which the image always sets.",
        surfaces: [AIO],
        names: ["SLEEP_INTERVAL"],
    },
    {
        reason: "Compose resolves it on the host into MODEL_IDLE_TIMEOUT.",
        surfaces: [AIO],
        names: ["AUDIO_MODEL_IDLE_TIMEOUT"],
    },
    {
        reason: "Fixed when the frontend is built. The published All-in-One image cannot take it at run time.",
        surfaces: [AIO],
        names: [
            "NEXT_PUBLIC_API_PATH_MODE",
            "NEXT_PUBLIC_API_URL",
            "NEXT_PUBLIC_APP_VERSION",
            "NEXT_PUBLIC_BUILD_TYPE",
            "NEXT_PUBLIC_LISTEN_TOGETHER_ALLOW_POLLING",
            "NEXT_PUBLIC_LOG_LEVEL",
        ],
    },
    {
        reason: "A developer option of a local frontend build, not of an image.",
        surfaces: [FRONTEND, AIO],
        names: ["ANALYZE"],
    },
    {
        reason: "The frontend image listens on its default port 3030, which Compose publishes as FRONTEND_PORT.",
        surfaces: [FRONTEND],
        names: ["PORT"],
    },
    {
        reason: "The name is too general to take from the host. LOG_LEVEL=debug has the same effect.",
        surfaces: [ANALYZER, TIDAL, DCLAP, AIO],
        names: ["DEBUG"],
    },
    {
        reason: "Deprecated alias of SETTINGS_ENCRYPTION_KEY, which the split stack requires and All-in-One generates. The alias would never apply.",
        surfaces: [BACKEND, WORKER, AIO, HOST],
        names: ["ENCRYPTION_KEY"],
    },
    {
        reason: "Offered for local development. Both Compose stacks use their own Redis.",
        surfaces: [HOST],
        names: ["REDIS_URL"],
    },
    {
        reason: "Selects GPUs for the analyzer. It comes from the container runtime, not from a soundspan setting.",
        surfaces: [DOCS, AIO],
        names: ["CUDA_VISIBLE_DEVICES"],
    },
    {
        reason: "A local variable of the All-in-One and frontend start scripts, set from STREAMING_ENGINE_MODE.",
        surfaces: [DOCS, AIO, FRONTEND],
        names: ["ENGINE_MODE"],
    },
    {
        reason: "The provider ignores it and only logs a warning, because the embedding contract fixes the limit.",
        surfaces: [DOCS, DCLAP, AIO],
        names: ["DCLAP_MAX_AUDIO_SECONDS"],
    },
]);
