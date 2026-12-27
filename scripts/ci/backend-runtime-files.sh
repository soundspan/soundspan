#!/usr/bin/env bash
# Check that an image contains the backend files that no startup error reports:
# the API description and the vibe vocabulary.
#
# Usage: backend-runtime-files.sh IMAGE BACKEND_DIRECTORY
set -euo pipefail

IMAGE=$1
BACKEND_DIRECTORY=$2
SCRIPT_DIRECTORY=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

timeout 120 docker run --rm --interactive --network none \
    --workdir "${BACKEND_DIRECTORY}" --entrypoint node "${IMAGE}" - \
    < "${SCRIPT_DIRECTORY}/backend-runtime-files.cjs"
