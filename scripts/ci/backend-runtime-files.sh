#!/usr/bin/env bash
# Check that an image contains the backend files that no startup error reports:
# the vibe vocabulary, and an API description with every path that the route
# source of this checkout documents.
#
# Usage: backend-runtime-files.sh IMAGE BACKEND_DIRECTORY
set -euo pipefail

IMAGE=$1
BACKEND_DIRECTORY=$2
REPOSITORY=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)

# Pull first, so that the time limit of the check does not include the download.
docker image inspect "${IMAGE}" > /dev/null 2>&1 \
    || timeout 900 docker pull --quiet "${IMAGE}"

timeout 120 docker run --rm --interactive --pull never --network none \
    --volume "${REPOSITORY}/backend/src/routes:/route-source:ro" \
    --workdir "${BACKEND_DIRECTORY}" --entrypoint node "${IMAGE}" - /route-source \
    < "${REPOSITORY}/scripts/ci/backend-runtime-files.cjs"
