# Stage 1: Dependencies
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS deps

WORKDIR /app

# Inject monorepo contract package into /packages so file:../packages/* links resolve.
COPY --from=media-metadata-contract . /packages/media-metadata-contract

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm ci && \
    npm cache clean --force

# Build local contract package expected by frontend imports.
RUN npx tsc -p /packages/media-metadata-contract/tsconfig.json

# Stage 2: Builder
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS builder

WORKDIR /app

# Copy dependencies
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/package*.json ./
COPY --from=deps /packages/media-metadata-contract /packages/media-metadata-contract

# Copy source code
COPY . .

# Accept build args for environment variables
ARG NEXT_PUBLIC_API_URL
ARG NEXT_PUBLIC_API_PATH_MODE=auto
ARG NEXT_PUBLIC_LOG_LEVEL
ARG NEXT_PUBLIC_BUILD_TYPE=nightly
ARG NEXT_PUBLIC_APP_VERSION
ARG NEXT_PUBLIC_LISTEN_TOGETHER_ALLOW_POLLING=false
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_API_PATH_MODE=$NEXT_PUBLIC_API_PATH_MODE
ENV NEXT_PUBLIC_LOG_LEVEL=$NEXT_PUBLIC_LOG_LEVEL
ENV NEXT_PUBLIC_BUILD_TYPE=$NEXT_PUBLIC_BUILD_TYPE
ENV NEXT_PUBLIC_APP_VERSION=$NEXT_PUBLIC_APP_VERSION
ENV NEXT_PUBLIC_LISTEN_TOGETHER_ALLOW_POLLING=$NEXT_PUBLIC_LISTEN_TOGETHER_ALLOW_POLLING

# Build Next.js application
RUN npm run build

# Stage 3: Production (Hardened)
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6

WORKDIR /app

# Install tini first
ARG DEBIAN_REFRESH
RUN apt-get update --error-on=any && apt-get upgrade -y && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*

# Set to production
ENV NODE_ENV=production

# Copy necessary files from builder
COPY --from=builder --chown=node:node /app/package*.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/.next ./.next
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/server.js ./server.js
COPY --from=builder --chown=node:node /app/server-proxy.js ./server-proxy.js
COPY --from=builder --chown=node:node /app/proxyTimeout.js ./proxyTimeout.js
COPY --from=builder --chown=node:node /packages/media-metadata-contract /packages/media-metadata-contract

# Copy healthcheck and entrypoint scripts
COPY --chown=node:node healthcheck.js ./
COPY docker-entrypoint.sh /usr/local/bin/

# Fix line endings, set entrypoint permissions, then remove dangerous tools
# NOTE: We keep /bin/sh because the runtime entrypoint script requires it
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && \
    chmod +x /usr/local/bin/docker-entrypoint.sh && \
    # Remove download/network utilities (prevents downloading malware)
    rm -f /usr/bin/wget /usr/bin/curl /bin/wget /bin/curl 2>/dev/null || true && \
    rm -f /usr/bin/nc /bin/nc /usr/bin/ncat /usr/bin/netcat 2>/dev/null || true && \
    rm -f /usr/bin/ftp /usr/bin/tftp /usr/bin/telnet 2>/dev/null || true && \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack && \
    # Next.js writes its image and fetch cache here at runtime. Group 0 with
    # owner permissions lets an arbitrary UID in group 0 (OpenShift
    # restricted-v2) write it as well as UID 1000.
    mkdir -p /app/.next/cache && \
    chown -R node:node /app/.next/cache && \
    chgrp -R 0 /app/.next/cache && \
    chmod -R g=u /app/.next/cache

# An arbitrary UID has no passwd entry or home directory.
ENV HOME=/tmp

# Fail the build when a UID other than 1000 in group 0 cannot write a runtime path.
USER 1500:0
RUN test -w /app/.next/cache

USER 1000

EXPOSE 3030

# Health check using Node.js (no wget needed)
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
    CMD ["node", "healthcheck.js"]

# Use tini for proper signal handling, with entrypoint script
ENTRYPOINT ["/usr/bin/tini", "--", "docker-entrypoint.sh"]
CMD ["node", "server.js"]
