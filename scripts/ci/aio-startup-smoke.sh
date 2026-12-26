#!/usr/bin/env bash
# Start an All-in-One image with empty data and wait until it is healthy.
#
# Usage: aio-startup-smoke.sh IMAGE
set -euo pipefail

IMAGE=$1
CONTAINER="soundspan-smoke-$$"
TIMEOUT_SECONDS=${SMOKE_TIMEOUT_SECONDS:-240}
SERVICES=(postgres redis backend frontend audio-analyzer vibe-provider-dclap)

cleanup() {
    docker rm --force --volumes "${CONTAINER}" > /dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
    echo "$1" >&2
    docker logs --tail 100 "${CONTAINER}" >&2 || true
    exit 1
}

# Health covers the web app and the API only, so check each service as well.
# Supervisor reports RUNNING after a service stays up for its start period.
services_not_running() {
    local status
    status=$(docker exec "${CONTAINER}" supervisorctl status 2>&1 || true)
    for service in "${SERVICES[@]}"; do
        grep -qE "^${service} +RUNNING" <<< "${status}" || printf '%s ' "${service}"
    done
}

wait_until_ready() {
    local deadline=$((SECONDS + TIMEOUT_SECONDS)) state waiting=all
    while [ "${SECONDS}" -lt "${deadline}" ]; do
        state=$(docker inspect --format '{{.State.Status}} {{.State.Health.Status}}' "${CONTAINER}")
        case "${state}" in
            "running healthy")
                waiting=$(services_not_running)
                [ -n "${waiting}" ] || return 0
                ;;
            running*) ;;
            *) fail "The container stopped during startup." ;;
        esac
        sleep 3
    done
    fail "Not ready after ${TIMEOUT_SECONDS} seconds. State: ${state}. Services not running: ${waiting}"
}

docker run --detach --name "${CONTAINER}" "${IMAGE}" > /dev/null
wait_until_ready
echo "All-in-One startup smoke test passed on $(docker exec "${CONTAINER}" uname -m)."
