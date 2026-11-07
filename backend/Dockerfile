# =============================================================================
# soundspan Backend Dockerfile
# =============================================================================
# Targets:
# - api-runtime (default): compiled backend API runtime (JS + migrations entrypoint)
# - worker-runtime: slim worker runtime (compiled JS + production dependencies)
# =============================================================================

# Stage 1: Full dependencies for build
FROM node:24-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9 AS deps

WORKDIR /app

# Inject monorepo contract package into /packages so file:../packages/* links resolve.
COPY --from=media-metadata-contract . /packages/media-metadata-contract

# Prisma picks its schema engine by the OpenSSL it detects. Installing the same
# OpenSSL 3 the runtime stages ship makes `npm ci` fetch the engine they use, so
# `prisma migrate deploy` never downloads one into node_modules at startup
# (which fails when the container runs as an arbitrary UID, e.g. OpenShift).
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

# Copy dependency manifests first for better layer caching
COPY package*.json ./
COPY prisma ./prisma/
# Prisma 7 CLI reads schema/migrations/datasource config from prisma.config.ts
COPY prisma.config.ts ./
COPY databaseUrl.js ./

# Let Prisma detect the same OpenSSL ABI as the API runtime during install.
RUN apt-get update --error-on=any && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

# Install all deps (includes dev deps needed for tsx/prisma CLI)
RUN npm ci && \
    npm cache clean --force

# Build local contract package expected by backend imports.
RUN npx tsc -p /packages/media-metadata-contract/tsconfig.json

# Generate Prisma client once against repo schema
RUN npx prisma generate

# Stage 2: Build TypeScript output for runtime stages
FROM deps AS build

# Copy source and build
COPY src ./src
COPY tsconfig.json ./
RUN npm run build

# Stage 3: Prune to production dependencies for slim worker image
FROM build AS worker-deps
RUN npm prune --omit=dev && npm cache clean --force

# Stage 4: Slim worker runtime (compiled JS + prod deps)
FROM node:24-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9 AS worker-runtime

WORKDIR /app

# ffmpeg is required by durable track identity (#457): scanner and audio-hash
# backfill stream hashing run in the worker process.
ARG DEBIAN_REFRESH
RUN apt-get update --error-on=any && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    tini \
    openssl \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# Copy minimal runtime artifacts
COPY --from=worker-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=worker-deps --chown=node:node /app/package*.json ./
COPY --from=worker-deps --chown=node:node /app/prisma ./prisma
COPY --from=worker-deps --chown=node:node /app/dist ./dist
COPY --from=worker-deps --chown=node:node /app/databaseUrl.js ./databaseUrl.js
COPY --from=worker-deps --chown=node:node /packages/media-metadata-contract /packages/media-metadata-contract

# Create writable runtime dirs and harden image. Runtime-written paths belong
# to group 0 with owner permissions so an arbitrary UID in group 0 (OpenShift
# restricted-v2) can write them as well as UID 1000.
RUN mkdir -p /app/cache /app/logs && \
    chown -R node:node /app/cache /app/logs && \
    chgrp -R 0 /app/cache /app/logs && \
    chmod -R g=u /app/cache /app/logs && \
    rm -f /usr/bin/wget /usr/bin/curl /bin/wget /bin/curl 2>/dev/null || true && \
    rm -f /usr/bin/nc /bin/nc /usr/bin/ncat /usr/bin/netcat 2>/dev/null || true && \
    rm -f /usr/bin/ftp /usr/bin/tftp /usr/bin/telnet 2>/dev/null || true && \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

# An arbitrary UID has no passwd entry or home directory.
ENV HOME=/tmp

USER 1000

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/worker.js"]

# Stage: prune to prod deps but keep a working Prisma CLI for the entrypoint's
# `./node_modules/.bin/prisma migrate deploy`. Prisma 7's prisma.config.ts imports
# "prisma/config", which must resolve from the app's own node_modules, so the
# CLI is reinstalled locally after prune (a global CLI cannot satisfy it).
FROM build AS api-deps
RUN PRISMA_VERSION=$(node -p "require('./node_modules/prisma/package.json').version") && \
    npm prune --omit=dev && \
    npm install --no-save prisma@"$PRISMA_VERSION" && \
    npm cache clean --force

# Stage 5: API runtime (compiled JS + migrations entrypoint; default backend target)
FROM node:24-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9 AS api-runtime

WORKDIR /app

# ffmpeg is required by API runtime (transcoding/audio paths).
ARG DEBIAN_REFRESH
RUN apt-get update --error-on=any && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    tini \
    openssl \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

COPY --from=api-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=api-deps --chown=node:node /app/package*.json ./
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --from=build --chown=node:node /app/prisma.config.ts ./
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/databaseUrl.js ./databaseUrl.js
COPY --from=build --chown=node:node /packages/media-metadata-contract /packages/media-metadata-contract

# Healthcheck + entrypoint
COPY --chown=node:node healthcheck.js ./
COPY docker-entrypoint.sh /usr/local/bin/

# Runtime-written paths belong to group 0 with owner permissions so an
# arbitrary UID in group 0 (OpenShift restricted-v2) can write them as well as
# UID 1000. `prisma -v` resolves the schema engine for this exact runtime now,
# so startup migrations never write into node_modules.
RUN mkdir -p /app/cache/covers /app/cache/transcodes /app/logs && \
    chown -R node:node /app/cache /app/logs && \
    chgrp -R 0 /app/cache /app/logs && \
    chmod -R g=u /app/cache /app/logs && \
    ./node_modules/.bin/prisma -v > /dev/null && \
    sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && \
    chmod +x /usr/local/bin/docker-entrypoint.sh && \
    rm -f /usr/bin/wget /usr/bin/curl /bin/wget /bin/curl 2>/dev/null || true && \
    rm -f /usr/bin/nc /bin/nc /usr/bin/ncat /usr/bin/netcat 2>/dev/null || true && \
    rm -f /usr/bin/ftp /usr/bin/tftp /usr/bin/telnet 2>/dev/null || true && \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

# An arbitrary UID has no passwd entry or home directory.
ENV HOME=/tmp

USER 1000

# Startup migrations must work without downloading a schema engine.
RUN --network=none ./node_modules/.bin/prisma -v

EXPOSE 3006

HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD ["node", "healthcheck.js"]

ENTRYPOINT ["/usr/bin/tini", "--", "docker-entrypoint.sh"]
CMD ["node", "dist/index.js"]
