#!/usr/bin/env bash
# Starts a complete, disposable soundspan (PostgreSQL, Redis, backend with workers,
# production frontend), scans a small generated library, and runs the predeploy
# journeys against it. The required journeys use a simulated API. These do not.
#
# Usage: scripts/verify-runtime.sh [playwright arguments]
#          for example: scripts/verify-runtime.sh auth.spec.ts library.spec.ts
#        scripts/verify-runtime.sh --keep   start and stay up until Ctrl-C
#   EVIDENCE_DIR=<path>  keep the evidence here (default: a new temporary folder)
#
# Needs Docker, ffmpeg, jq, `npm run setup:ci` and the Chromium headless shell.
# It uses free loopback ports and its own containers. It never touches the
# docker-compose stacks, their volumes or a real library.
# Exit 0: every check passed. Exit 1: a check failed. Exit 2: it could not run.
set -uo pipefail

# Settings of the developer's shell must not reach the program under test: they can
# name a real server. Only these variables pass.
if [ -z "${VERIFY_CLEAN_ENV:-}" ]; then
    keep=(VERIFY_CLEAN_ENV=1)
    for variable in PATH HOME TMPDIR LANG EVIDENCE_DIR PLAYWRIGHT_BROWSERS_PATH \
        DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG XDG_RUNTIME_DIR; do
        if [ -n "${!variable:-}" ]; then keep+=("$variable=${!variable}"); fi
    done
    exec env -i "${keep[@]}" bash "${BASH_SOURCE[0]}" "$@"
fi

# Each background job gets its own process group, so that cleanup reaches its children.
set -m

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
evidence="${EVIDENCE_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/soundspan-evidence.XXXXXX")}"
work="$(mktemp -d "${TMPDIR:-/tmp}/soundspan-verify.XXXXXX")"
# Without this check, an empty path would point below the root folder.
if [ -z "$evidence" ] || [ ! -d "$work" ]; then
    echo "verify-runtime: cannot create a temporary folder" >&2
    exit 2
fi
name="soundspan-verify-$$"
# The journeys sign in as a listener, because one of them checks that a listener
# does not see the administrator tabs.
export SOUNDSPAN_TEST_USERNAME=predeploy SOUNDSPAN_TEST_PASSWORD=predeploy-password
owner=runtime-owner owner_password=runtime-owner-password
pids=()
failed=0

die() {
    echo "verify-runtime: $*" >&2
    exit 2
}

# stop_group <pid>: ends the whole process group, also a member that ignores SIGTERM.
stop_group() {
    local try
    kill -TERM -- "-$1" 2>/dev/null
    for try in {1..100}; do
        kill -0 -- "-$1" 2>/dev/null || break
        [ "$try" -lt 100 ] || kill -KILL -- "-$1" 2>/dev/null
        sleep 0.1
    done
    wait "$1" 2>/dev/null
}

cleanup() {
    local pid
    for pid in "${pids[@]:-}"; do
        if [ -n "$pid" ]; then stop_group "$pid"; fi
    done
    docker rm -f "$name-postgres" "$name-redis" >/dev/null 2>&1
    rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

record() {
    printf '%s\t%s\t%s\n' "$1" "$2" "$3" | tee -a "$evidence/results.tsv"
    if [ "$1" = FAIL ]; then failed=1; fi
}

free_port() {
    python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'
}

# wait_for <seconds> <what> <command...>
wait_for() {
    local deadline=$((SECONDS + $1)) what="$2"
    shift 2
    until "$@" >/dev/null 2>&1; do
        [ "$SECONDS" -lt "$deadline" ] || die "$what was not ready; see $evidence"
        sleep 0.5
    done
}

require_tools() {
    local tool
    for tool in docker ffmpeg jq curl python3 node; do
        command -v "$tool" >/dev/null || die "$tool is not installed"
    done
    [ -d "$repo/backend/node_modules" ] && [ -d "$repo/frontend/node_modules" ] ||
        die "dependencies are missing; run: npm run setup:ci"
}

# Two albums by two artists, with tones that tell the tracks apart. The queue
# journey needs more than eight tracks.
make_library() {
    local artist album track folder
    for artist in 1 2; do
        album="Runtime Album $artist"
        folder="$work/music/Runtime Artist $artist/$album"
        mkdir -p "$folder"
        for track in {1..8}; do
            ffmpeg -v error -f lavfi -i "sine=frequency=$((artist * 200 + track * 40)):duration=20" \
                -metadata artist="Runtime Artist $artist" -metadata album_artist="Runtime Artist $artist" \
                -metadata album="$album" -metadata title="Runtime Track $artist-$track" \
                -metadata track="$track" "$folder/0$track.flac" || return 1
        done
    done
}

start_stores() {
    docker run -d --rm --name "$name-postgres" -p 127.0.0.1::5432 -e POSTGRES_USER=soundspan \
        -e POSTGRES_PASSWORD=soundspan -e POSTGRES_DB=soundspan pgvector/pgvector:pg16 >/dev/null &&
        docker run -d --rm --name "$name-redis" -p 127.0.0.1::6379 redis:7-alpine >/dev/null
}

build_frontend() {
    # Empty values win over a frontend/.env.local that names a real server.
    NEXT_PUBLIC_API_URL="" NEXT_PUBLIC_API_PATH_MODE="" BACKEND_URL="$api" npm --prefix "$repo/frontend" run build >"$evidence/frontend-build.log" 2>&1
}

# The containers start in the foreground. A signal then waits until Docker knows
# them, and cleanup can remove them. The slow parts after that run side by side.
prepare() {
    local library frontend
    start_stores || die "the containers did not start"
    make_library &
    library=$!
    build_frontend &
    frontend=$!
    pids+=("$library" "$frontend")
    wait "$library" || die "ffmpeg could not create the library"
    wait "$frontend" || die "the frontend build failed; see $evidence/frontend-build.log"
}

published() { docker port "$name-$1" "$2/tcp" | head -n 1 | sed 's/.*://'; }

configure_backend() {
    local secret
    secret="$(node -p 'crypto.randomBytes(32).toString("hex")')"
    export DATABASE_URL="postgresql://soundspan:soundspan@127.0.0.1:$(published postgres 5432)/soundspan"
    export REDIS_URL="redis://127.0.0.1:$(published redis 6379)"
    export SESSION_SECRET="$secret" JWT_SECRET="$secret" INTERNAL_API_SECRET="$secret"
    export SETTINGS_ENCRYPTION_KEY="${secret:0:32}"
    # Saving the settings would otherwise rewrite the .env of the checkout.
    export ENABLE_ENV_FILE_SYNC=false
    export MUSIC_PATH="$work/music" TRANSCODE_CACHE_PATH="$work/transcodes" ALLOWED_ORIGINS="$web"
}

# Both servers listen on 0.0.0.0, and this run has published passwords. The preload
# keeps them on loopback without a change to the product.
restrict_to_loopback() {
    mkdir -p "$work/run" "$work/home"
    cat >"$work/loopback.cjs" <<'NODE'
const net = require("node:net");
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
    return listen.apply(this, args.map((arg) => (arg === "0.0.0.0" ? "127.0.0.1" : arg)));
};
NODE
}

start_backend() {
    # -h 127.0.0.1 skips the server that only runs the init scripts.
    wait_for 60 PostgreSQL docker exec "$name-postgres" pg_isready -h 127.0.0.1 -U soundspan -d soundspan
    (cd "$repo/backend" && npx prisma generate && npx prisma migrate deploy) \
        >"$evidence/migrate.log" 2>&1 || die "the migration failed; see $evidence/migrate.log"
    # The backend loads .env from its working directory. A developer's file can name a
    # real Lidarr or Audiobookshelf, so it starts in an empty folder.
    (cd "$work/run" && HOME="$work/home" PORT="${api##*:}" TSX_TSCONFIG_PATH="$repo/backend/tsconfig.json" exec node \
        --require "$work/loopback.cjs" --import "$repo/backend/node_modules/tsx/dist/loader.mjs" "$repo/backend/src/index.ts") \
        >"$evidence/backend.log" 2>&1 &
    pids+=("$!")
    wait_for 90 "the backend" curl -fsS -m 3 "$api/api/health/ready"
}

start_frontend() {
    (cd "$repo/frontend" && HOME="$work/home" NODE_ENV=production PORT="${web##*:}" BACKEND_URL="$api" \
        exec node --require "$work/loopback.cjs" server.js) \
        >"$evidence/frontend.log" 2>&1 &
    pids+=("$!")
    wait_for 60 "the frontend" curl -fsS -m 3 "$web/login"
}

call() {
    curl -sS -m 15 -H "Authorization: Bearer $token" -H 'Content-Type: application/json' "$@"
}

create_listener() {
    npm --prefix "$repo/backend" run create:testuser >"$evidence/listener.log" 2>&1
    # The script exits 0 after an error, so its message is the only proof.
    grep -q "Test user ready" "$evidence/listener.log" || die "the listener could not be created"
}

register_owner() {
    curl -sS -m 15 -H 'Content-Type: application/json' -o "$work/register.json" \
        -d "{\"username\":\"$owner\",\"password\":\"$owner_password\"}" \
        "$web/api/onboarding/register"
    token="$(jq -r '.token // empty' "$work/register.json")"
    [ -n "$token" ] || die "the first account could not be created"
    call -X POST -d '{}' "$web/api/onboarding/complete" >"$evidence/onboarding.json"
}

library_is_complete() {
    call "$web/api/library/tracks?limit=50" >"$evidence/tracks.json"
    [ "$(jq '[.. | .title? // empty | strings | select(startswith("Runtime Track"))] | unique | length' "$evidence/tracks.json")" = 16 ]
}

scan_library() {
    call -X POST -d '{}' "$web/api/library/scan" >"$evidence/scan.json"
    local deadline=$((SECONDS + 60))
    until library_is_complete; do
        if [ "$SECONDS" -ge "$deadline" ]; then
            record FAIL "scan: all 16 files are in the library" tracks.json
            return
        fi
        sleep 1
    done
    record PASS "scan: all 16 files are in the library" tracks.json
}

# The history journey checks the track menu only when the listener has a play.
seed_play() {
    local track listener
    track="$(jq -r 'first(.. | objects | select((.title? // "") | tostring | startswith("Runtime Track")) | .id)' "$evidence/tracks.json")"
    listener="$(curl -sS -m 15 -H 'Content-Type: application/json' \
        -d "{\"username\":\"$SOUNDSPAN_TEST_USERNAME\",\"password\":\"$SOUNDSPAN_TEST_PASSWORD\"}" \
        "$web/api/auth/login" | jq -r '.token // empty')"
    curl -fsS -m 15 -H "Authorization: Bearer $listener" -H 'Content-Type: application/json' \
        -d "{\"trackId\":\"$track\"}" "$web/api/plays" >"$evidence/play.json" || die "the play could not be recorded"
}

# A skipped journey is not a pass. It gets its own line, and a run in which every
# journey was skipped proves nothing.
record_skips() {
    local line
    while IFS= read -r line; do
        record SKIP "journey: ${line##*predeploy/}" journeys.log
    done < <(grep -E '^ +- +[0-9]+ tests/e2e/' "$evidence/journeys.log")
}

run_journeys() {
    local specs=(tests/e2e/predeploy)
    if [ "$#" -gt 0 ]; then specs=("$@"); fi
    (cd "$repo/frontend" && SOUNDSPAN_UI_BASE_URL="$web" npx playwright test "${specs[@]}" \
        --workers=3 --reporter=list --output="$evidence/journeys") >"$evidence/journeys.log" 2>&1
    local status=$?
    grep -E '^ +[0-9]+ (passed|failed|skipped|flaky|did not run)' "$evidence/journeys.log"
    record_skips
    if [ "$status" = 0 ] && ! grep -qE '^ +[0-9]+ passed' "$evidence/journeys.log"; then
        die "no journey ran to its end"
    elif [ "$status" = 0 ]; then
        record PASS "journeys: the browser suite against the real backend" journeys.log
    else
        record FAIL "journeys: the browser suite against the real backend" journeys.log
    fi
}

keep_running() {
    echo "soundspan: $web"
    echo "owner:     $owner / $owner_password"
    echo "listener:  $SOUNDSPAN_TEST_USERNAME / $SOUNDSPAN_TEST_PASSWORD"
    echo "backend:   $api"
    echo "evidence:  $evidence"
    wait "${pids[@]}"
}

require_tools
mkdir -p "$evidence" || die "cannot create $evidence"
: >"$evidence/results.tsv"
api="http://127.0.0.1:$(free_port)"
web="http://127.0.0.1:$(free_port)"
prepare
configure_backend
restrict_to_loopback
start_backend
start_frontend
register_owner
create_listener
scan_library
if [ "${1:-}" = --keep ]; then
    keep_running
    exit 0
fi
if [ "$failed" = 0 ]; then seed_play; fi
run_journeys "$@"
echo "evidence: $evidence"
exit "$failed"
