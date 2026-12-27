# Deployment Guide

This guide covers Docker-based deployment options and standard runtime operations.

For Kubernetes deployments, see [`KUBERNETES.md`](KUBERNETES.md).
For reverse proxy/tunnel routing, see [`REVERSE_PROXY_AND_TUNNELS.md`](REVERSE_PROXY_AND_TUNNELS.md).
For container-by-container environment variables (required/optional, defaults, and purpose), see [`ENVIRONMENT_VARIABLES.md`](ENVIRONMENT_VARIABLES.md).

## Supported Hardware

All published images run on 64-bit Linux, on these processors:

- **Intel and AMD (`amd64`)**
- **ARM (`arm64`)**, for example a Raspberry Pi 5 or an ARM cloud server. The
  operating system must be 64-bit.

Docker selects the correct image for your processor. Both use the same analysis
code and models. In the test songs, tempo, key, moods and tags match exactly, and
loudness and dynamic range differ slightly.

The analyzer is tested on a native ARM server and on an emulated Raspberry Pi 4
processor, not on physical Raspberry Pi boards.

Audio analysis is the heaviest task. On a small ARM board, the first analysis of a
large library takes a long time. If the board runs short of
memory, set `Audio Analysis Workers` to 1 in the admin settings.

## Important: Frontend Build-Time Environment Variables

In production frontend images, `NEXT_PUBLIC_*` values are compiled into the browser bundle at image build time.

- Runtime changes to `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_API_PATH_MODE`, or `NEXT_PUBLIC_LISTEN_TOGETHER_ALLOW_POLLING` on a pre-published image do not change browser behavior.
- For pre-published images, use reverse-proxy path routing for backend API traffic:
    - route `/api/*` to backend (`:3006`)
    - route app pages/assets to frontend (`:3030`)
- Keep frontend runtime `BACKEND_URL` pointed at backend so frontend proxy routes can reach the API.
- In Helm individual mode, the chart injects `BACKEND_URL` to the in-cluster backend service by default, sets `NEXT_PUBLIC_API_URL` to an empty string (equivalent to unset for prebuilt image behavior), and mirrors `LISTEN_TOGETHER_ALLOW_POLLING` into `NEXT_PUBLIC_LISTEN_TOGETHER_ALLOW_POLLING` (still subject to build-time behavior in prebuilt images).

If you need a different `NEXT_PUBLIC_*` behavior, build a custom frontend image with your desired build args.

## Quick Start

### One-command install (AIO container)

```bash
docker run -d \
  --name soundspan \
  -p 3030:3030 \
  -v /path/to/your/music:/music \
  -v soundspan_data:/data \
  ghcr.io/soundspan/soundspan:latest
```

Open `http://localhost:3030` and create your account.

The AIO image starts the MusicCNN analyzer and the CPU-first DCLAP ONNX provider
by default. The backend sends text and audio vibe embedding work to DCLAP over
container loopback. The provider vendors a few hundred MB of artifacts. Plan for up to 8 GiB of
memory. Both programs run on the CPU: the images [cannot use a GPU](ADVANCED_ANALYSIS_AND_GPU.md#gpu-support).

### Hosts with little memory

Audio analysis needs the most memory. To turn it off, set
`AUDIO_ANALYSIS_ENABLED=false`. The AIO container then does not start the analyzer or
the DCLAP provider, and you can lower its memory limit:

```bash
docker run -d \
  --name soundspan \
  --memory 2g \
  -e AUDIO_ANALYSIS_ENABLED=false \
  -p 3030:3030 \
  -v /path/to/your/music:/music \
  -v soundspan_data:/data \
  ghcr.io/soundspan/soundspan:latest
```

2 GiB is a starting point. A large library can need more, so check the memory use
with `docker stats soundspan` during a library scan before you lower the limit further.

While analysis is off, the Vibe Map and vibe search are not available. Songs that are not
analyzed yet wait, and the analyzer adds no mood, tempo or loudness data to them. To analyze
them, raise the memory limit and recreate the container without the variable.

## Compose File Matrix

| File                                    | Purpose                                                                                                                                | Typical command                                                                                 |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `docker-compose.aio.yml`                | All-in-one (AIO) soundspan container (frontend+backend+db+redis bundled)                                                               | `docker compose -f docker-compose.aio.yml up -d`                                                |
| `docker-compose.yml`                    | Split stack (frontend, backend, postgres, redis, sidecars, analyzers, and default DCLAP vibe provider) with deployment-safe canonical ports and optional worker profile | `docker compose -f docker-compose.yml up -d`                                                    |
| `docker-compose.override.ha.yml`        | HA-focused override for split stack (`backend` API role, dynamic backend host-port for scale-out, worker profile ready)                | `docker compose -f docker-compose.yml -f docker-compose.override.ha.yml --profile worker up -d` |
| `docker-compose.services.yml`           | Optional external Lidarr service layered onto either stack above                                                                       | `docker compose -f docker-compose.yml -f docker-compose.services.yml up -d`                     |
| `docker-compose.local.yml`              | Local npm/tsx host-run dependencies only (postgres+redis; optional analyzer profile), using +1 collision-avoidance ports               | `docker compose -f docker-compose.local.yml up -d postgres-local redis-local`                   |
| `docker-compose.override.lite-mode.yml` | Optional override to disable analyzers in split stack                                                                                  | `cp docker-compose.override.lite-mode.yml docker-compose.override.yml && docker compose up -d`  |
| `docker-bake.json`                      | Docker Buildx Bake file for building images by group (core/db/external/analysis/aio)                                                   | `docker buildx bake core`                                                                       |

Deployment defaults in compose files use canonical ports:

- Frontend: `3030 -> 3030`
- Backend: `3006 -> 3006`
- PostgreSQL: `5432 -> 5432` (bound to `127.0.0.1`)
- Redis: `6379 -> 6379` (bound to `127.0.0.1`)

For local host-run development, use +1 ports to avoid collisions:

```bash
# PostgreSQL and Redis must run first. The setup script stops without them.
docker compose -f docker-compose.local.yml up -d postgres-local redis-local
./scripts/dev-setup.sh

# The script creates backend/.env with empty secrets. Fill in SESSION_SECRET,
# SETTINGS_ENCRYPTION_KEY and INTERNAL_API_SECRET (openssl rand -base64 32), and
# set MUSIC_PATH. Then install all packages and create the database tables:
npm run setup
(cd backend && npx prisma generate && DATABASE_URL=postgresql://soundspan:soundspan@localhost:5433/soundspan npm run db:migrate)

# Start each server in its own terminal, from the repository root
cd backend && PORT=3007 npm run dev
cd frontend && PORT=3031 BACKEND_URL=http://127.0.0.1:3007 NEXT_PUBLIC_API_URL=http://127.0.0.1:3007 NEXT_PUBLIC_API_PATH_MODE=direct npm run dev
```

### Local host-run guardrails (ports + testing)

- Treat `3030`/`3006` as potentially occupied by a live/local deployment. For local host-run validation and E2E, use `3031`/`3007`.
- `auto` mode uses frontend proxy routing by default; set `BACKEND_URL=http://127.0.0.1:3007` so proxied API calls reach the correct backend in host-run local dev.
- If you want direct browser-to-backend calls in host-run dev, set both `NEXT_PUBLIC_API_URL=http://127.0.0.1:3007` and `NEXT_PUBLIC_API_PATH_MODE=direct`.
- For Playwright against host-run stack, pin the UI base URL explicitly:

```bash
SOUNDSPAN_UI_BASE_URL=http://127.0.0.1:3031 npm --prefix frontend run test:predeploy
```

- On constrained machines, prefer targeted Playwright chunks with one worker before full suites:

```bash
SOUNDSPAN_UI_BASE_URL=http://127.0.0.1:3031 npm --prefix frontend exec -- playwright test tests/e2e/predeploy/social-history.spec.ts --workers=1
```

## Compose Multi-Replica Notes (Split Stack)

The AIO image is a single-container topology. For replica scaling, use `docker-compose.yml`.

Recommended role split:

- `backend` service: API role (`BACKEND_PROCESS_ROLE=api`)
- `backend-worker` service: worker role (enabled via `--profile worker`)

Example (2 API replicas + 1 worker):

```bash
BACKEND_PROCESS_ROLE=api BACKEND_PORT=0 \
docker compose -f docker-compose.yml --profile worker up -d \
  --scale backend=2 \
  --scale backend-worker=1
```

Equivalent using HA override:

```bash
BACKEND_PORT=0 docker compose -f docker-compose.yml -f docker-compose.override.ha.yml \
  --profile worker up -d \
  --scale backend=2 \
  --scale backend-worker=1
```

Notes:

- `BACKEND_PORT=0` avoids fixed host-port collisions when scaling backend replicas on one Docker host.
- Worker-required env var reference is documented in [`ENVIRONMENT_VARIABLES.md`](ENVIRONMENT_VARIABLES.md).
- Keep `LISTEN_TOGETHER_REDIS_ADAPTER_ENABLED=true`, `LISTEN_TOGETHER_STATE_SYNC_ENABLED=true`, and `LISTEN_TOGETHER_STATE_STORE_ENABLED=true` for cross-replica Listen Together behavior.
- Keep `LISTEN_TOGETHER_MUTATION_LOCK_ENABLED=true` for per-group playback/queue/ready write serialization across replicas.
- Keep `LISTEN_TOGETHER_ALLOW_POLLING=false` (default) unless your load balancer guarantees sticky sessions.
- `LISTEN_TOGETHER_RECONNECT_SLO_MS` (default `5000`) controls reconnect-latency warning threshold.
- `SCHEDULER_CLAIM_SKIP_WARN_THRESHOLD` (default `3`) controls consecutive scheduler-claim skip warnings.
- Keep `READINESS_REQUIRE_DEPENDENCIES=true` so readiness fails fast on PostgreSQL/Redis outages.
- Tune `READINESS_DEPENDENCY_CHECK_INTERVAL_MS` and `READINESS_DEPENDENCY_CHECK_TIMEOUT_MS` for dependency probe cadence/timeouts.
- For frontend replicas `>1`, put a reverse proxy/load balancer in front and route app traffic to the frontend service; fixed host-port publishing on each replica is not a safe scale pattern.
- Redis remains critical for sessions/queues/realtime; use a highly available Redis endpoint for HA-focused deployments.
- Compose defaults set `REDIS_FLUSH_ON_STARTUP=false` to preserve Redis stream/group metadata unless you explicitly override it.

## File ownership (UID and GID)

The split-stack containers read and write your music as UID `1000` and GID
`1000`. If your storage needs a different owner, set both IDs in `.env`:

```bash
SOUNDSPAN_UID=1500
SOUNDSPAN_GID=1500
```

Use numeric IDs. The UID must not be `0`. New downloads get this owner. Files
that already exist keep theirs. PostgreSQL and Redis keep their own users, and
Lidarr uses `PUID` and `PGID`.

The containers also join group `0`. That group can write the cache, log and
data directories inside the images, so any UID works. It gives no root
privileges. The YouTube Music container does not need it, because it changes
the owner of its own volume at startup.

A new installation needs no other step. If the stack has run before, its volumes
belong to the old UID. Change the owner before you start with the new IDs:

1. Set `SOUNDSPAN_UID` and `SOUNDSPAN_GID` in `.env`.
2. Build the images: `docker compose --profile worker build`
3. Stop the stack: `docker compose --profile worker down`
4. Change the owner of the volumes. Replace `1500` with your UID:

```bash
docker compose run --rm --no-deps --user 0:0 --entrypoint chown backend -R 1500:0 /app/cache /app/logs
```

```bash
docker compose run --rm --no-deps --user 0:0 --entrypoint chown tidal-streamer -R 1500:0 /data
```

5. Start the stack again: `docker compose up -d`. If you use the worker, run
   `docker compose --profile worker up -d`. If you use override files, add the
   same `-f` options to every command.

On Kubernetes, set the IDs in the
[chart's pod security context](KUBERNETES.md#custom-uid-and-gid). The AIO
container always uses UID and GID `1000` for media.

## Building Images with Docker Bake

The repository includes a `docker-bake.json` file that defines all buildable images organized into groups. This is an alternative to `docker compose build` when you want fine-grained control over which images to build, or want to leverage BuildKit parallelism across targets.

### Prerequisites

Docker Buildx is required (included by default with Docker Desktop and recent Docker Engine installs):

```bash
docker buildx version
```

### Groups

| Group      | Description                                                           |
| ---------- | --------------------------------------------------------------------- |
| `default`  | All buildable split-stack images                                      |
| `core`     | Application services only                                             |
| `db`       | Tags upstream images locally (pgvector/pgvector:pg16, redis:7-alpine) |
| `external` | Streaming sidecars                                                    |
| `analysis` | ML audio analysis services                                            |
| `aio`      | All-in-one container                                                  |

### Usage

Build a specific group:

```bash
# Build core application images (frontend + backend + worker)
docker buildx bake core

# Build streaming sidecars only
docker buildx bake external

# Build everything (all split-stack images)
docker buildx bake

# Build the all-in-one image
docker buildx bake aio
```

Build a single target:

```bash
docker buildx bake frontend
docker buildx bake backend
```

Build multiple groups at once:

```bash
docker buildx bake core external analysis
```

Override tags (useful for pushing to a registry):

```bash
docker buildx bake core \
  --set frontend.tags=ghcr.io/soundspan/soundspan-frontend:1.0.0 \
  --set backend.tags=ghcr.io/soundspan/soundspan-backend:1.0.0 \
  --set backend-worker.tags=ghcr.io/soundspan/soundspan-backend-worker:1.0.0
```

Override frontend build args:

```bash
docker buildx bake frontend \
  --set 'frontend.args.NEXT_PUBLIC_BUILD_TYPE=release' \
  --set 'frontend.args.NEXT_PUBLIC_LOG_LEVEL=warn'
```

Dry run (print resolved build configuration without building):

```bash
docker buildx bake --print core
```

### Using bake with Compose

You can continue using `docker compose up -d` after building with bake. The
split-stack services are build-only in `docker-compose.yml`, so use an override
with explicit image keys when you want Compose to run the bake-built tags:

```yaml
# docker-compose.override.yml
services:
    frontend:
        image: ghcr.io/soundspan/soundspan-frontend:1.0.0
    backend:
        image: ghcr.io/soundspan/soundspan-backend:1.0.0
    backend-worker:
        image: ghcr.io/soundspan/soundspan-backend-worker:1.0.0
```

Then run `docker compose --profile worker up -d`.

### Notes

- The `db` group tags upstream images locally (`pgvector/pgvector:pg16` and `redis:7-alpine`). These are not custom builds — the group exists for completeness so you can pre-pull and tag them in air-gapped or CI environments.
- The `backend` and `backend-worker` targets share the same Dockerfile (`backend/Dockerfile`) but use different build stages (`api-runtime` and `worker-runtime` respectively).
- The `core` group is the most common choice for local development builds.

### Essentia model mirror

The audio analyzer and All-in-One images copy the MusiCNN models from
`ghcr.io/soundspan/soundspan-essentia-models` by digest. A build needs `ghcr.io`.
It does not need `essentia.upf.edu`.

[`services/audio-analyzer/models/`](../services/audio-analyzer/models) defines the
mirror. Its [`SHA256SUMS`](../services/audio-analyzer/models/SHA256SUMS) file is the
source of truth for the model files. Every image build checks the copied files
against it and fails on a difference.

The models have their own license. It allows non-commercial use only. See the
[model notice](../services/audio-analyzer/models/NOTICE.md). The images carry this
notice and the upstream license in `/app/licenses/essentia-models`.

**Warning:** Do not replace a model file. A different file changes the analysis
output, and every library must then be analyzed again.

To publish the mirror again after a change to the notice or the Dockerfile:

1. Sign in to `ghcr.io` with an account that can write packages.
2. Create a `docker-container` builder. The default builder cannot rewrite the
   timestamps, so its digest is not reproducible.

    ```bash
    docker buildx create --name essentia-models --driver docker-container
    ```

3. Build and push the image from the repository root. This is the only step that
   contacts `essentia.upf.edu`.

    ```bash
    SOURCE_DATE_EPOCH=0 docker buildx build services/audio-analyzer/models \
      --builder essentia-models \
      --platform linux/amd64 --provenance=false --sbom=false \
      --output type=image,name=ghcr.io/soundspan/soundspan-essentia-models:musicnn-1,push=true,rewrite-timestamp=true
    ```

4. Make sure that the package is public. Otherwise, source builds cannot pull it.
5. Put the printed manifest digest in both `Dockerfile` and
   `services/audio-analyzer/Dockerfile`.
6. Keep the old digest in the registry. Older commits need it to build.

### Essentia ARM64 wheel

PyPI has no Linux ARM64 wheel of `essentia-tensorflow`. The ARM64 builds of the audio
analyzer and All-in-One images install a wheel that soundspan builds from source.
They copy it from `ghcr.io/soundspan/soundspan-essentia-arm64` by digest. The `amd64`
builds use the PyPI wheel.

[`services/audio-analyzer/essentia-arm64/`](../services/audio-analyzer/essentia-arm64)
defines the wheel image. Its
[notice](../services/audio-analyzer/essentia-arm64/NOTICE.md) lists the source commit
and the licenses. The ARM64 images carry it in `/app/licenses/essentia-arm64`.

**Warning:** A different wheel can change the analysis output. Publish only a wheel
whose results match `amd64`.

To build and publish the wheel again:

1. Run the [`Essentia ARM Wheel`](../.github/workflows/essentia-arm-wheel.yml)
   workflow. It builds the wheel, compares its analysis with `amd64` and analyzes one
   song on an emulated Raspberry Pi 4 processor.
2. Read the comparison in the run summary. Tempo, key, moods and tags must match.
3. Download the artifact `essentia-wheel-aarch64` into an empty folder. Compare its
   checksum with the run summary.
4. Update the file name and checksum in `SHA256SUMS`, `Dockerfile` and `NOTICE.md`.
5. Sign in to `ghcr.io` with an account that can write packages. Then build and push
   the image from the repository root. Use a tag that does not exist yet.

    ```bash
    docker buildx create --name essentia-arm64 --driver docker-container
    SOURCE_DATE_EPOCH=0 docker buildx build services/audio-analyzer/essentia-arm64 \
      --builder essentia-arm64 --build-context wheel=/path/to/wheel-folder \
      --platform linux/arm64 --provenance=false --sbom=false \
      --output type=image,name=ghcr.io/soundspan/soundspan-essentia-arm64:<tag>,push=true,rewrite-timestamp=true
    ```

6. Make sure that the package is public. Otherwise, source builds cannot pull it.
7. Put the new tag and digest in both `Dockerfile` and
   `services/audio-analyzer/Dockerfile`.

## Updating a Deployment

### AIO or other prebuilt images

```bash
docker compose -f docker-compose.aio.yml pull && \
  docker compose -f docker-compose.aio.yml up -d
```

### Split stack

The split-stack application and sidecar services are build-only. Refresh base
images, rebuild locally, and restart the stack:

```bash
docker compose build --pull && docker compose up -d
```

**Warning:** This command does not touch `backend-worker`. If you run the worker,
it keeps the old image. Add the profile to both parts:

```bash
docker compose --profile worker build --pull && docker compose --profile worker up -d
```

If you use override files, add the same `-f` options to every command.

## Maintainer Release Flow (Images + Helm Chart)

Use semantic versions without a `v` prefix (example: `1.6.0`).

1. Prepare and verify the release version surfaces in one command:

```bash
node scripts/release/version-sync.mjs --write --version 1.6.0
```

This updates and verifies:

- `backend/package.json` + `backend/package-lock.json`
- `frontend/package.json` + `frontend/package-lock.json`
- `charts/soundspan/Chart.yaml` (`version` + `appVersion`)
- `charts/soundspan/values.yaml` image tags for release images
- `CHANGELOG.md` (`[Unreleased]` promotion + scaffold reset)

It also validates the expected package names:

- `soundspan-backend`
- `soundspan-frontend`

2. Commit and push the release prep:

```bash
git add frontend/package.json frontend/package-lock.json backend/package.json backend/package-lock.json charts/soundspan/Chart.yaml charts/soundspan/values.yaml CHANGELOG.md
git commit -m "chore(release): prepare 1.6.0"
git push origin main
```

3. Draft release notes from the previous release tag to the release commit. This renders the maintainer template in `docs/maintainers/RELEASE_NOTES_TEMPLATE.md` against the prepared changelog section:

```bash
node scripts/release/generate-notes.mjs \
  --version 1.6.0 \
  --from 1.5.0 \
  --output /tmp/soundspan-1.6.0-release-notes.md
```

The release version is the default comparison target and changelog ref, so both
generated URLs remain immutable after the tag is published. Use `--to` only to
override the comparison target for an exceptional workflow; it does not change
the changelog ref.

Helm release reference for notes and operator docs:

- chart repo URL: `https://soundspan.github.io/soundspan`
- chart name: `soundspan`
- chart reference: `soundspan/soundspan`

4. Publish the GitHub release with the same tag:

```bash
gh release create 1.6.0 --target main --notes-file /tmp/soundspan-1.6.0-release-notes.md
```

Publishing the release triggers:

- All Docker image workflows (release-tagged images in GHCR)
- Helm chart publishing to `gh-pages`

The Helm chart workflow waits until all required release-tagged images exist in GHCR before publishing chart artifacts.

### Prereleases

Prerelease tags do not update the Docker `:latest` tags, but the Helm workflow
still publishes the prerelease chart version to the repository index. Mark the
GitHub release as a prerelease, for example with `gh release create
2.2.0-rc.1 --prerelease`, and pin Helm upgrades with `--version 2.2.0-rc.1`.
The release validator rejects semantic versions containing build metadata (`+`).

## Release Channels

### Stable (recommended)

```bash
docker pull ghcr.io/soundspan/soundspan:latest
# or specific version
docker pull ghcr.io/soundspan/soundspan:X.Y.Z
```

### Main channel (development)

```bash
docker pull ghcr.io/soundspan/soundspan:main
```

Main-channel builds may be unstable and are not recommended for production.
If you need deterministic rollbacks, use immutable `main-<sha>` tags.
`<sha>` is the start of the commit hash, usually seven characters. The
[package page](https://github.com/orgs/soundspan/packages) lists the exact tags.

## Linux bind-mount note for `/data`

Named volumes are recommended. If you bind-mount `/data`, ensure required subdirectories exist and are writable:

```bash
mkdir -p /path/to/soundspan-data/postgres /path/to/soundspan-data/redis
```

If startup logs show permission errors, `chown` the host path to the UID/GID shown in logs.

## What the AIO container includes

- Web interface (port `3030`)
- API server (internal)
- PostgreSQL database (internal)
- Redis cache (internal)
- MusicCNN/Essentia audio analyzer (enabled by default)
- DCLAP ONNX vibe provider (enabled by default on internal port `8092`); the
  backend drives text and audio embedding through `VIBE_PROVIDER_URL`

---

## See also

- [Configuration and Security](CONFIGURATION_AND_SECURITY.md) — Secret handling, external access, and security hardening
- [Environment Variables](ENVIRONMENT_VARIABLES.md) — Complete env var reference by container
- [Integrations Guide](INTEGRATIONS.md) — Lidarr, Audiobookshelf, Soulseek, YouTube Music, TIDAL setup
- [Kubernetes Guide](KUBERNETES.md) — Helm and manual Kubernetes deployment
- [Reverse Proxy and Tunnels](REVERSE_PROXY_AND_TUNNELS.md) — Edge routing for split deployments
- [Advanced Analysis and GPU](ADVANCED_ANALYSIS_AND_GPU.md) — Audio analysis, DCLAP vibe embeddings and GPU support
